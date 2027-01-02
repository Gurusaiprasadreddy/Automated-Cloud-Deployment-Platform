# Releasing to AWS

With `DEPLOY_DRIVER=aws`, DeployHub releases to the ECS services created by Terraform. The driver is tested against an in-memory fake of AWS.

**The first three releases on a real AWS account, all on 1 January 2027:**

| Release | Result | Total time | Both versions answering |
|---|---|---|---|
| First attempt | Failed: traffic moved, then DeployHub's own connection was lost and the rollback could not reach AWS | - | up to 28 s |
| To a newer version | Succeeded | 3 min 42 s | 0.4 s |
| Back to the earlier version | Succeeded | 3 min 53 s | 0.7 s |

The first attempt exposed two faults, which were fixed before the other two: a lost connection counted as a broken release, and ECS started the slot's old version next to the new one. The second fix is confirmed on AWS. The first is covered by tests only, because the connection held.

During the last two of these, AWS counted 12,579 visitor requests and no server errors. It cannot count requests that never arrived, and two releases are too few for a claim about downtime. Traffic follows about 14 seconds after the load balancer rule changes; until then visitors get the old version.

**Rollback was tested the same day**, by pushing two broken versions and a repaired one. GitHub's computers sent requests for 30 minutes meanwhile:

| Pushed version | Result | Total time | Failed requests | Longest outage |
|---|---|---|---|---|
| Never healthy | Rolled back before receiving visitors | 2 min 1 s | 0 | 0 s |
| Crashes after going live | Rolled back to the previous version | 2 min 46 s | 645 | 46 s |
| Repaired | Succeeded | 3 min 21 s | 0 | 0 s |

All 645 failures, out of 25,159 requests, fall in the 46 seconds after the crash. About 36 seconds went on confirming the crash, 0.5 on the rollback itself, and 10 until visitors were served again. Each kind ran once, so these are examples, not averages. Data: [aws-rollback-2027-01-01.csv](results/aws-rollback-2027-01-01.csv).

**Later that day, with faster checks,** a normal, a crashing and a repaired version were released during a 20-minute visitor test. The crash was confirmed after 6 seconds instead of 36, and the longest outage fell from 46 to 20 seconds: 279 of 16,773 requests failed. Most of what remains is the time AWS takes to move the traffic back. The normal releases took 3 min 24 s and 3 min 29 s without a failed request. This too is one run of each. Data: [aws-step4-2027-01-01.csv](results/aws-step4-2027-01-01.csv).

**On 2 January 2027, each kind of release ran 10 times,** in turn, while GitHub's computers sent 100,611 requests over two hours. All 30 ended as expected. Times are the median, with the range in brackets:

| Release | Result | Total time | Failed requests |
|---|---|---|---|
| Normal | 10 of 10 succeeded | 207 s (195–219) | 11, in 3 of the 10 releases |
| Never healthy | 10 of 10 rolled back before receiving visitors | 143 s (134–151) | 0 |
| Crashes after going live | 10 of 10 rolled back | 151 s (145–171) | 3,403; 289 to 424 for each crash |

| In each crash | Median | Range |
|---|---|---|
| From the crash until DeployHub decides to roll back | 8.1 s | 6.1–13.0 s |
| Rollback by DeployHub | 1.5 s | 1.4–4.4 s |
| From then until visitors get the previous version | 12.7 s | 10.4–16.1 s |
| **Period with failed requests** | **23.6 s** | **20.8–30.9 s** |

About half of each outage comes after DeployHub has finished, probably while the load balancer applies the change.

**These releases are not zero-downtime.** The 11 failures in normal releases came in three bursts, each shorter than half a second. So did 4 of the 3,403, which came before that version went live. One more request failed after the last release. AWS recorded no server errors in the minutes of the four bursts, which points to the network between GitHub and AWS, but this is not proven. Data: [aws-30-releases-2027-01-02.csv](results/aws-30-releases-2027-01-02.csv).

## What happens in a release

| Phase | On AWS |
|---|---|
| Build | Wait until GitHub Actions has published the image for the commit to ECR |
| Deploy | Register a task definition with the new image, put it in the idle service with no tasks, and once the old version is gone from that service, start as many tasks as the running version has |
| Validate | Require healthy results from the load balancer's checks. Traffic has not moved yet |
| Switch traffic | Set the load balancer rule to 100% for the new slot, then move automatic scaling to it |
| Watch | Keep checking. The old version is still running |
| Finish | Stop the old version's tasks |

On a failure, traffic goes back to the old slot first, then the failed tasks are stopped.

A **manual deployment** releases the newest commit found in ECR. **Deploy again** releases an earlier image, as long as ECR still has it. ECR keeps about the newest 20 versions.

## Set it up

You need the `foundation` stack and an environment with `enable_load_balancer` and `enable_services` turned on. See [INFRASTRUCTURE.md](INFRASTRUCTURE.md). `initial_image_tag` can stay unset; DeployHub makes the first release.

**1. Give DeployHub its own limited role.** Terraform creates one that can release this application and nothing else. In the environment's folder, run:

```powershell
terraform output deployer_role_arn
```

Add a profile to `C:\Users\YOU\.aws\config`, with `source_profile` naming the profile you sign in with:

```ini
[profile deployhub]
role_arn       = <the ARN from above>
source_profile = default
region         = ap-south-1
```

**2. Switch the driver.** In `backend/.env`:

```ini
DEPLOY_DRIVER=aws
AWS_PROFILE=deployhub
```

Restart DeployHub. No AWS keys belong in `.env`.

**3. Connect the project.** Run this in the environment's folder, and paste the result into the project's Settings under **AWS target**:

```powershell
terraform output -json sample_app
```

**4. Push to `main`.** Nothing else is needed: every 30 seconds DeployHub looks for a new image in ECR, and releases it. This works on a computer that GitHub cannot reach. Images that existed before the target was saved are not released, and a version that failed is not tried again. Turn it off under Settings with **Release every push automatically**.

A GitHub webhook is optional. With it, a release appears while GitHub is still building, and a failed build is shown. GitHub must then be able to reach DeployHub; see the README.

To release without a push, press **Deploy newest image**.

## Demonstrate a rollback

The sample app can break on purpose, and only on AWS, so the broken version passes every check on GitHub.

1. In `sample-app/src/fault.js`, set `FAULT` to `'unhealthy'` or `'crash'`, commit and push.
2. Watch the release in DeployHub. An unhealthy version never receives visitors. A crashing version goes live, exits 30 seconds after its first visitor, and is replaced by the previous version.
3. Set `FAULT` back to `'none'` and push again.

A crash needs visitors: open the app's address, or start the **Visitor test** workflow, which also measures what visitors notice.

## Repeat the measurements

`backend/scripts/evaluate-aws.js` releases a normal, an unhealthy and a crashing version in turn, 10 times each, and writes the times to a CSV file. It uses images that are already in ECR and its own temporary database, and takes about one and a half hours. Close DeployHub first, so that only one program releases. Run it in `backend`, in Git Bash:

```bash
AWS_PROFILE=deployhub TARGET_FILE=target.json OUTPUT=results.csv \
NORMAL=<commit>,<commit> UNHEALTHY=<commit> CRASH=<commit> node scripts/evaluate-aws.js
```

`target.json` is the output of `terraform output -json sample_app`, and the commits are full SHAs. Start the **Visitor test** for 120 minutes when the script asks for visitors. Switch the app off afterwards.

## Good to know

- **Repeat step 3** whenever Terraform has recreated the load balancer or services, because their identifiers change.
- **Registration closes** in this mode once one account exists, since every account could release to AWS.
- **After the release**, DeployHub keeps watching, shows CloudWatch charts and logs, and sends alerts by email. See [MONITORING.md](MONITORING.md).
- **Watch period.** The load balancer checks every 5 seconds and needs two failures to call a task unhealthy. When no task of the new version works, DeployHub rolls back at once; otherwise it waits for the number of failures in the project's settings. A watch shorter than about 30 seconds can miss a crash. New projects use 120, and check every 5 seconds.
- **Automatic scaling.** With `max_tasks` above 1, AWS adds tasks to the slot with traffic when its CPU use passes 50%, and removes them later. The idle slot never scales. A new version starts with as many tasks as the live one had at that moment. Projects connected before scaling existed need step 3 again. On AWS, the rules followed the traffic through two releases and a rollback, and the idle slot stayed empty. Under load, AWS went [from 1 to 3 tasks and back](CI.md#high-traffic-test), with the threshold lowered to 15% for the demonstration.
- **Simulated history is kept** and labelled. Simulated versions cannot be deployed to AWS.
- **If DeployHub loses its connection** during a health check or rollback, it keeps trying until AWS answers. Meanwhile visitors keep the version they had, and both versions may be running and billed.
- **Stopping DeployHub** during a release is safe: the release is rolled back at the next start. Until then, both versions may be running and billed.

## If a release fails

The deployment page shows the reason from AWS.

| Message | Likely cause |
|---|---|
| `The build succeeded but published no image` | The three GitHub variables are missing. See [CI.md](CI.md) |
| `ECS service … was not found` | `enable_services` is off, or the target in Settings is out of date |
| `must contain both target groups` | The load balancer rule was changed by hand. Run `terraform apply` |
| `is not authorized to perform` | Wrong profile, or the role is missing a permission |
| `Timed out during building` | GitHub Actions did not finish within 15 minutes |
| `Timed out during deploying` | Tasks started but the load balancer gave no verdict. Check the target group in the AWS console |
