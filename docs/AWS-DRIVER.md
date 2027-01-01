# Releasing to AWS

With `DEPLOY_DRIVER=aws`, DeployHub releases to the ECS services created by Terraform. The driver is tested against an in-memory fake of AWS.

**One release has run on a real AWS account, on 1 January 2027, and it did not finish cleanly.** Traffic moved to the new version, then DeployHub's own internet connection failed. It exposed two faults, which are fixed and covered by tests but have not been tried on real AWS since:

- A lost connection counted as a broken release, and the rollback gave up when it could not reach AWS. Now DeployHub waits for the connection and then continues.
- ECS started a task of the slot's old version next to the new one, so some visitors still got the old version for up to 28 seconds after the switch. Now the old version is removed from the slot before anything starts there.

No downtime figure can be taken from that release, because the measuring computer was offline.

## What happens in a release

| Phase | On AWS |
|---|---|
| Build | Wait until GitHub Actions has published the image for the commit to ECR |
| Deploy | Register a task definition with the new image, put it in the idle service with no tasks, and once the old version is gone from that service, start as many tasks as the running version has |
| Validate | Require healthy results from the load balancer's checks. Traffic has not moved yet |
| Switch traffic | Set the load balancer rule to 100% for the new slot |
| Watch | Keep checking. The old version is still running |
| Finish | Stop the old version's tasks |

On a failure, traffic goes back to the old slot first, then the failed tasks are stopped.

A **manual deployment** releases the newest commit found in ECR. **Deploy again** releases an earlier image, as long as ECR still has it.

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

**4. Connect GitHub.** Add the webhook shown in Settings, with the events **Pushes** and **Workflow runs**. GitHub must be able to reach DeployHub; see the README.

Then push to `main`, or press **Deploy newest image**.

## Good to know

- **Repeat step 3** whenever Terraform has recreated the load balancer or services, because their identifiers change.
- **Registration closes** in this mode once one account exists, since every account could release to AWS.
- **After the release**, DeployHub keeps watching, shows CloudWatch charts and logs, and sends alerts by email. See [MONITORING.md](MONITORING.md).
- **Watch period.** The load balancer checks every 10 seconds and needs two failures to call a task unhealthy. A watch shorter than about 30 seconds can miss a crash. New projects use 120.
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
