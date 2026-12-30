# Release to Docker on this computer

With `DEPLOY_DRIVER=docker`, DeployHub makes real blue-green releases without a cloud account and without cost. It fetches the code from GitHub, builds the image, runs it in containers and moves real traffic between them.

It is not AWS. Everything runs on one computer, so it cannot show how ECS, a load balancer or CloudWatch behave.

## Set it up

You need Docker Desktop running and Git installed. In `backend/.env`:

```ini
DEPLOY_DRIVER=docker
```

Restart DeployHub and create a project:

| Field | Value for the sample app |
|---|---|
| GitHub repository | `Gurusaiprasadreddy/Automated-Cloud-Deployment-Platform` |
| App folder | `sample-app` |
| Container port | `3000` |
| Health check path | `/health` |

Press **Deploy**. When the release is live, **Open the live app** shows it. The first release takes longer, because Docker downloads the base images.

The app must listen on the port in the `PORT` environment variable. A private repository works if Git on this computer can already fetch it without asking for a password.

**If a build hangs at `npm ci`,** containers cannot look up internet names on your network. Add `DOCKER_BUILD_HOSTS=registry.npmjs.org` to `backend/.env`. DeployHub then looks the name up itself and passes the address to the build.

## How a release works

```mermaid
flowchart LR
  V[Browser] -->|127.0.0.1:8100| P[nginx proxy]
  P -->|all traffic| B[blue container]
  P -.->|after the switch| G[green container]
  E[Deployment engine] -->|build, start, check| G
  E -->|reload| P
```

| Step | On this computer | On AWS |
|---|---|---|
| Build | `docker build` of the commit | GitHub Actions pushes to ECR |
| Start the new version | New container in the idle slot | ECS service in the idle slot |
| Health check | HTTP request to the container | ECS and target group health |
| Switch traffic | nginx reloads with a new target; open requests finish on the old one | Load balancer rule weights |
| Roll back | nginx points back to the old container, which is still running | Weights are restored |

Each project has one proxy, on the first free port from 8100 to 8199. Deleting the project in DeployHub removes its containers, network and images.

## Failures you can cause

The **Scenario** menu causes real faults:

| Scenario | What DeployHub does | Expected result |
|---|---|---|
| The build fails | Asks Docker for a build stage that does not exist | `Failed`; nothing was started |
| New version fails its health checks | Tells the app to listen on the wrong port | `Rolled back`; traffic never moved |
| New version crashes after going live | Kills the container while it serves traffic | `Rolled back`; visitors see errors until the switch back |

## Downtime test

While a release replaces a live version, DeployHub requests the health path through the proxy every 100 ms. It counts an error, a 5xx answer or no answer within 2 seconds as a failure. The result is shown on the page of each release.

Each request opens a new connection. Visitors who reuse connections are covered by [the load test](#releases-under-load).

Measured on 30 December 2026: ten releases of each kind, with the sample app at commit `51309e0` and the default health settings. Three projects ran at the same time on one Windows 11 computer with Docker 29.1.3.

| Release | Result | Failed requests | Longest outage | Rollback time | Total time |
|---|---|---|---|---|---|
| Healthy | 10 of 10 succeeded | 0 of 1,995 | none | – | 25.3 s (24.7–26.2) |
| Unhealthy | 10 of 10 rolled back | 0 of 1,359 | none | 1.4 s (1.3–2.0) | 18.3 s (17.9–19.6) |
| Crash after going live | 10 of 10 rolled back | 509 of 1,597 | 5.4 s (5.3–5.7) | 0.9 s (0.8–1.3) | 22.5 s (21.6–23.4) |

Times are the median, with the range in brackets. The [raw data](results/local-docker-2026-12-30.csv) has one row for each release.

**Crash detection took 5.2 s (5.0–5.3).** It is the main part of the outage, because DeployHub waits for three failed checks, two seconds apart, before it rolls back. Fewer or faster checks shorten the outage, but make a rollback over a brief problem more likely. Detection starts when DeployHub sends the kill command, and rollback time includes removing the failed container, so the two add up to slightly more than the outage.

What these results do not show:

- Every release used the same commit and Docker's build cache. A release with changed code or dependencies takes longer to build.
- An outage shorter than 100 ms could fall between two requests.
- They say nothing about AWS, which must be measured separately with the same [evaluation plan](SPEC.md#10-evaluation-plan).

## Self-repair

DeployHub also replaces a version that breaks after its release. See [MONITORING.md](MONITORING.md). Measured ten times by killing the live container, with three projects at the same time:

| Measure | Median | Range |
|---|---|---|
| Recovered without a person | 10 of 10 | |
| Time until the failure was detected | 5.4 s | 4.6–6.4 s |
| **Time visitors were affected** | **15.8 s** | 14.9–16.7 s |

[Raw data](results/local-docker-recovery-2026-12-30.csv). This takes longer than a rollback during a release, because the old version is gone and a replacement must start and pass its checks first. Between runs, the measuring script changed the time of earlier recoveries, so that each counted as a separate incident.

## High load

A separate container sent requests to `/api/version` through the proxy, ten seconds at each rate, three times. Each version runs in one container limited to one processor.

| Requests a second | Failed | Median response | 95th percentile |
|---|---|---|---|
| 100 | 0 of 3,000 | 3.5 ms (2.3–3.5) | 6.1 ms (3.1–6.5) |
| 200 | 0 of 6,000 | 3.3 ms (2.2–3.4) | 4.8 ms (2.9–5.2) |
| 300 | 0 of 9,000 | 3.2 ms (2.1–3.3) | 5.5 ms (2.8–5.6) |
| 400 | 0 of 12,000 | 3.2 ms (2.1–3.4) | 12 ms (2.9–85) |
| 500 | 0 of 15,000 | 3.7 ms (2.2–5.6) | 189 ms (7.8–190) |
| 600 | 0 of 18,000 | 850 ms (8.5–1,939) | 1,460 ms (25–2,517) |

Values are the median of the three rounds, with the range in brackets. The app handles 300 requests a second comfortably. Around 500 it uses its whole processor and requests start to queue. The rounds differ because other programs were using the same computer.

**Limit of the local proxy.** nginx opens a new connection to the app for each request, and runs out of connection numbers after about 28,000 within a minute. Beyond that, visitors get error 502. Reusing connections avoids this, but lost requests during switches when tested.

There is one container per version, so this says nothing about adding tasks under load. That needs AWS.

### Releases under load

Five releases while 200 requests a second arrived on reused connections: **0 of 36,000 requests failed**, and the 95th percentile stayed below 5 ms.

An earlier version lost 1 of 24,000 requests this way, because nginx closed reused connections during a switch. In a harsher test it lost 371 of 29,403 requests over 224 switches. After changing one proxy setting (`keepalive_min_timeout`), it lost 0 of 29,433 over 225 switches. `switching.test.js` now checks this.

[Raw data](results/local-docker-load-2026-12-30.csv).

## Security

Building and running a repository runs its code on your computer. Only deploy repositories you trust. DeployHub limits the damage: containers have a read-only file system, no Linux capabilities, and limits on memory, processor and processes; ports are open to this computer only; and registration closes after the first account. This is not a sandbox for hostile code.

## Test it

```powershell
npm run test:docker   # needs Docker and MongoDB; about two minutes
```

The tests release a small app from a temporary Git repository to real containers, and remove everything afterwards.
