# Monitoring and self-repair

DeployHub keeps checking a version after its release. If the version stops working, DeployHub raises an alert and replaces it. The project's **Monitoring** tab shows the current health, the last hour as charts, the alerts and the app's output.

| | Local Docker | AWS |
|---|---|---|
| State | Tested and measured with real containers | Charts, app output and alerts worked on real AWS. Self-repair after a finished release was tested only against a fake AWS |
| Health check | HTTP request to the container | Target health from the load balancer |
| Charts | Response time, processor and memory, every 10 seconds | Requests, server errors, response time, healthy tasks, processor and memory from CloudWatch, one value a minute. Server errors include those the load balancer returns when no task works |
| App output | `docker logs` | CloudWatch Logs |
| Alerts | On the dashboard | On the dashboard, and by email through Amazon SNS |

The simulator has health and alerts, but no charts or app output.

## What happens when the live version breaks

```mermaid
flowchart TD
  A[Checks fail several times in a row] --> B[Alert: stopped working]
  B --> C{Same version already tried?}
  C -->|no| D[Release the same version again]
  C -->|yes| E[Release the newest earlier version not tried yet]
  D --> F{Healthy?}
  E --> F
  F -->|yes| G[Alert: replaced]
  F -->|no| C
  E -.->|none left, or 3 attempts in 30 minutes| H[Alert: needs your attention]
```

- **The number of failed checks** and the time between them come from the project's health settings.
- **Every replacement is a normal blue-green release.** It gets traffic only after passing its health checks.
- **The same version comes first**, because many crashes have nothing to do with the code.
- **A check that cannot be made is not a failure.** If Docker is stopped or AWS refuses the request, the state is "Cannot check" and nothing is replaced.
- **On AWS, ECS goes first.** It replaces failed tasks itself, so DeployHub waits 3 minutes before it steps in. While at least one task is healthy, the service counts as working.
- **DeployHub must be running.** Checks stop while it is closed.

Turn this off for a project with **Repair the live version automatically** in its settings. Alerts are still raised.

## Try it

With the simulator or local Docker, open **Monitoring** and press **Stop the live version to test recovery**. In Docker mode this kills the real container. Wait 30 minutes or deploy again before repeating it: a second failure soon after the first is treated as the version's fault, and DeployHub looks for an earlier one.

## Alerts

| Alert | When |
|---|---|
| Stopped working | The live version failed its checks |
| Works again | It recovered before DeployHub replaced it |
| Replaced the broken release | A recovery succeeded |
| Needs your attention | Automatic recovery has nothing left to try |
| Was rolled back, or failed | A release did not succeed |

Alerts are kept for 90 days and chart values for one day.

**Email on AWS.** Set `alert_email` in the environment's Terraform settings and open the confirmation link that AWS sends. Then paste `terraform output -json sample_app` into the project's settings. It contains the alert topic and the log group, so repeat this step if the target was added before they existed. Terraform also creates CloudWatch alarms that work when DeployHub is closed.

**Cost on AWS.** CloudWatch charges for each metric read through its API. DeployHub reads 13 metrics at most once a minute, and only while someone has the Monitoring tab open.
