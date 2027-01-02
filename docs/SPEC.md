# DeployHub technical specification

Sections marked **Built** describe code in this repository. Sections marked **Planned** are designs that have not been tested on AWS.

## 1. Scope

DeployHub takes a GitHub push to a running release on AWS ECS Fargate. It must:

1. deploy automatically when the connected branch is pushed;
2. keep the current version serving until its replacement has proved healthy;
3. return to the previous version, without a person acting, when the replacement is unhealthy;
4. show logs, status, history and statistics for each release;
5. create its AWS resources with Terraform.

Out of scope: Kubernetes, multiple regions, database migrations of deployed applications, and team accounts.

## 2. Architecture

```mermaid
flowchart LR
  Dev[Developer] -->|push| GH[GitHub]
  GH -->|signed webhook| API[DeployHub API]
  GH --> GA[GitHub Actions]
  GA -->|image| ECR[Amazon ECR]
  GH -->|signed build result| API
  UI[React dashboard] <-->|REST and event stream| API
  API <--> DB[(MongoDB)]
  API --> ENG[Deployment engine]
  ENG -->|driver| AWS[ECS services and ALB rule]
  AWS --> CW[CloudWatch]
  ENG --> SNS[SNS alerts]
```

| Component | Responsibility | State |
|---|---|---|
| Dashboard | Sign-in, projects, live release view, history, statistics | Built |
| API | Authentication, ownership checks, webhooks, event stream | Built |
| Deployment engine | Order of release steps, health decisions, rollback, restart recovery | Built |
| Simulated driver | Stands in for AWS in development and tests | Built |
| Docker driver | Real releases to containers on one computer, for demonstrations without a cloud ([guide](LOCAL-DOCKER.md)) | Built and measured |
| AWS driver | Same interface, using ECS, Elastic Load Balancing and ECR ([guide](AWS-DRIVER.md)) | Built and tested against a fake AWS; [releases and rollbacks](AWS-DRIVER.md) also measured on real AWS |
| Live watcher | Checks live versions, replaces broken ones, raises alerts ([guide](MONITORING.md)) | Built; measured on local Docker |
| Monitoring | Charts, app output and alerts, from Docker or CloudWatch | Built; the CloudWatch and SNS parts have not run on real AWS |
| Build workflow | Test, build, verify, push to ECR ([details](CI.md)) | Built; every push to `main` publishes an image |
| Image watcher | Releases each new image found in ECR, so a push needs no webhook | Built; tested against a fake AWS |
| Build result | GitHub's `workflow_run` webhook tells DeployHub how the build ended | Built |
| Terraform | Network, cluster, load balancer, registry, CI role, budget ([details](INFRASTRUCTURE.md)) | Applied to a real account; `dev` was switched on and off several times |

## 3. Release lifecycle (Built)

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> building
  queued --> deploying: redeploy of an existing image
  building --> deploying
  building --> failed
  deploying --> validating
  validating --> switching
  switching --> baking
  baking --> succeeded
  deploying --> rolling_back
  validating --> rolling_back
  switching --> rolling_back
  baking --> rolling_back
  rolling_back --> rolled_back: previous version is serving
  rolling_back --> failed: no previous version, or rollback error
```

| Phase | What happens | On failure |
|---|---|---|
| `building` | Test the code, build and push the image | `failed`; nothing was started |
| `deploying` | Start the version in the idle slot | Stop it; traffic never moved |
| `validating` | Require `healthyThreshold` passes in a row within `maxAttempts` | Stop it; traffic never moved |
| `switching` | Send all traffic to the new slot | Restore the old slot |
| `baking` | Watch the live version for about `bakeSeconds`; the old slot stays running | After `unhealthyThreshold` failures in a row, or at once when the platform reports that nothing works, restore the old slot |

Rules the engine keeps:

- **One release at a time per project.** Others wait in version order. A partial unique index in MongoDB enforces this as well as the code.
- **A release is promoted only after baking.** Until then `project.live` names the previous version, which is the rollback target.
- **Restarts are safe.** At startup, an interrupted release is rolled back, or completed if it had already been promoted. The queue then resumes.
- **A stuck step ends.** Each driver call has a 15-minute limit.
- **Manual rollback is a redeploy.** It reuses an earlier image and passes through the same health checks.

Limits today: the API must run as **one process**, because the queue worker and the event stream live in its memory. A separate watcher checks releases after baking ends, and only while the API runs.

## 4. Data model (Built)

| Collection | Main fields | Constraints |
|---|---|---|
| `users` | `name`, `email`, `passwordHash` | Unique `email` |
| `projects` | `owner`, `name`, `repo{fullName, branch}`, `containerPort`, `appPath`, `autoRecover`, `autoDeploy`, `seenImage{sha, pushedAt}`, `health{…}`, `webhookSecret`, `lastVersion`, `aws{…}`, `live{driver, slot, deployment, version, imageUri, since}` | Unique `owner + name`; an AWS target belongs to one project |
| `builds` | `project`, `sha`, `conclusion`, `url` | Unique `project + sha`; removed after 30 days |
| `deployments` | `project`, `version`, `trigger`, `commit`, `imageUri`, `slot`, `status`, `active`, `driver`, `trafficSwitched`, `failure{stage, reason}`, `stages[]`, `durationMs`, `rollbackDurationMs`, `traffic{requests, failed, longestOutageMs, observedMs}`, `deliveryId` | Unique `project + version`; one `active` per project; unique `project + deliveryId` |
| `alerts` | `project`, `deployment`, `at`, `level`, `title`, `detail`, `delivery` | Removed after 90 days |
| `samples` | `project`, `at`, `latencyMs`, `cpuPercent`, `memoryMb` | Removed after one day; local Docker only |
| `deploymentlogs` | `deployment`, `seq`, `at`, `level`, `stage`, `message` | Unique `deployment + seq` |

`driver` records where a release ran, so results from the simulator, local Docker and AWS are never mixed.

## 5. API (Built)

Requests and responses are JSON. Errors are `{ "error": string, "details"?: [{ field, message }] }`. Resources of other users return 404.

| Method and path | Purpose |
|---|---|
| `POST /api/auth/register`, `/login`, `/logout` | Manage the session cookie |
| `GET /api/auth/me` | Current user |
| `GET /api/projects` | Projects with latest deployment, and overall statistics |
| `POST /api/projects` | Create; the response is the only one containing the webhook secret |
| `GET`, `PUT`, `DELETE /api/projects/:id` | Read, replace settings, delete |
| `POST /api/projects/:id/webhook-secret` | Replace the webhook secret |
| `GET /api/projects/:id/deployments?limit&before` | History, newest first |
| `POST /api/projects/:id/deployments` | Deploy now; `scenario` applies to the simulator and Docker drivers only |
| `GET /api/projects/:id/monitoring` | Live health, charts of the last hour, recent alerts |
| `GET /api/projects/:id/logs` | Newest output of the live app |
| `POST /api/projects/:id/break` | Break the live version for a demonstration; not available on AWS |
| `GET /api/deployments/:id` | One deployment |
| `POST /api/deployments/:id/redeploy` | Release an earlier successful version again |
| `GET /api/deployments/:id/events` | Server-Sent Events: `log`, `status`, `end` |
| `POST /api/webhooks/github/:projectId` | GitHub receiver for `push` and `workflow_run` |
| `PUT /api/projects/:id/aws` | Set the AWS target from Terraform's `sample_app` output |
| `GET /api/meta` | Active driver and default health settings |
| `GET /api/health` | Health of DeployHub itself |

## 6. GitHub flow

**Webhook (Built).** The API checks `X-Hub-Signature-256` against the raw body, then the event, repository and branch. `X-GitHub-Delivery` makes repeated deliveries harmless. It answers 202 at once and deploys in the background.

**Build (Built).** GitHub Actions tests the code, builds and verifies an image tagged with the commit SHA, and pushes it to ECR once AWS is configured. It gets AWS access through GitHub's OIDC provider, so no AWS keys are stored on GitHub.

**Build result (Built).** The push webhook creates the deployment, which waits in `building` until the image tagged with its commit appears in ECR. If the build fails, GitHub's signed `workflow_run` webhook ends the wait at once; otherwise it ends after 15 minutes. This replaced an earlier plan for a separate callback, because it needs no extra endpoint or secret.

## 7. AWS design (Built)

| Resource | Design |
|---|---|
| Network | One VPC per environment, two availability zones, public and private subnets |
| Load balancer | One shared ALB, HTTP only; each project has its own rule, by host name once a domain exists |
| Compute | One ECS cluster; each project has a `blue` and a `green` Fargate service |
| Traffic | The rule forwards to both target groups with weights 100/0; a switch swaps the weights |
| Registry | One ECR repository per project, immutable tags, image scanning, a lifecycle rule for old images |
| Logs | One CloudWatch log group per project with 14-day retention in dev and 90-day in prod |
| Alerts | SNS topic for DeployHub's alerts, and alarms for server errors and unhealthy tasks |

**Why two ECS services.** ECS also offers built-in blue-green deployments, and task sets with an external controller. Two ordinary services keep the release and rollback decisions in DeployHub, which is what this project sets out to demonstrate, and map directly to the driver interface. The cost is more code than the built-in option.

**Health checks of the idle slot:** a target group that no listener rule uses is not health-checked. The design keeps both groups in the rule, with the idle one at weight 0. The first real release confirmed that the idle group then reports real health.

**Cost control.** The load balancer and running tasks are charged by the hour even when idle. Tasks run in public subnets, with a security group that admits only the load balancer, which avoids paying for a NAT gateway. The load balancer, the services and the NAT gateway are switched off by default. A `foundation` stack keeps the registry, CI role, state bucket and budget alert; `dev` and `prod` are separate environments. See [INFRASTRUCTURE.md](INFRASTRUCTURE.md).

**Scaling.** AWS Application Auto Scaling keeps the average CPU use near 50%, with 1 to 3 tasks by default. Terraform creates the rules for both slots, and DeployHub turns them on for the slot with traffic only. The idle slot gets a minimum of 0, because AWS moves the task count into the allowed range at every change, which would otherwise start the old version again. DeployHub starts each new version with as many tasks as the running one. On AWS, the rules followed the traffic during releases, and [tasks were added and removed under load](CI.md#high-traffic-test) with a lowered threshold.

## 8. Security

| Area | Measure | State |
|---|---|---|
| Passwords | bcrypt, cost 12 | Built |
| Sessions | 12-hour JWT in an `HttpOnly`, `SameSite=Strict` cookie; `Secure` in production | Built |
| Sign-in abuse | 20 sign-in or registration attempts per address in 15 minutes | Built |
| Webhook secrets | AES-256-GCM at rest, shown once, replaceable | Built |
| Configuration | Validated at startup; `.env` is ignored by Git | Built |
| AWS access | Separate IAM roles for builds, DeployHub and task start, limited to project resources | Built |
| Registration | Closed after the first account unless DeployHub runs on the simulator | Built |
| Production secrets | AWS Secrets Manager | Planned |

Signing out clears the cookie but does not revoke a copied token before it expires. Behind a load balancer, set Express `trust proxy`, or all visitors share one rate limit.

## 9. Roadmap

| Stage | Result | Done when | State |
|---|---|---|---|
| 1. Design | This specification | Reviewed | Draft |
| 2. Platform | Accounts, projects, webhooks, dashboard; also the engine on a simulator | Tests pass; each simulated failure ends correctly | Built |
| 3. Build pipeline | Sample application, image, workflow | A push produces a verified image; ECR push is ready to switch on | Built |
| 4. Infrastructure | Terraform stacks | `apply` and `destroy` both run cleanly; a push publishes to ECR | Applied; a push publishes to ECR. A full destroy and rebuild is open |
| 5. AWS driver | Build callback and real releases | A push changes the version served by the ALB | Releases work on AWS; starting them from a push is tested offline |
| 6. Self-healing | Failure tests on AWS, watching after release | A broken version is rolled back on AWS | Measured on local Docker; on AWS, [each failure was rolled back once](AWS-DRIVER.md). 10 runs of each are open |
| 7. Monitoring | CloudWatch metrics and logs, SNS alerts | A rollback sends an alert | Done on AWS: charts and logs were read, and rollback alerts arrived by email |
| 8. Evaluation | Measured results | Every row in section 10 has data | Local Docker results done, except rebuilding the infrastructure and scaling; AWS results open |

## 10. Evaluation plan

Use only deployments whose `driver` is `aws` for claims about AWS. Results from `docker` are real but describe one computer; they are in [LOCAL-DOCKER.md](LOCAL-DOCKER.md#downtime-test). Never use `simulated`. Repeat each test at least 10 times and report the median and the range.

| Experiment | Method | Measure |
|---|---|---|
| Successful release | Push a healthy change | `durationMs` |
| Unhealthy release | Push a version whose health path returns 503 | Final status, `rollbackDurationMs`, failed user requests |
| Crash after release | Push a version that exits after going live | Detection time, rollback time, failed user requests |
| Downtime | Send constant requests throughout each release | Failed requests and longest gap |
| High load | Raise the request rate in steps | Task count and response times |
| Rebuild infrastructure | `destroy`, then `apply` | Time and manual steps needed |

Describe releases as zero-downtime only if the downtime test records no failed requests.
