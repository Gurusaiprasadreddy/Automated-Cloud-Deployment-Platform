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

Measured on 30 December 2026 with the sample app and default health settings, five releases of each kind, three projects running at the same time on one Windows 11 computer:

| Release | Result | Failed requests | Longest outage | Rollback time | Total time |
|---|---|---|---|---|---|
| Healthy | 5 of 5 succeeded | 0 of 1,089 | none | – | 28.5 s (26.9–30.3) |
| Unhealthy | 5 of 5 rolled back | 0 of 753 | none | 1.5 s (1.4–2.7) | 20.8 s (20.3–24.3) |
| Crash after going live | 5 of 5 rolled back | 267 of 893 | 5.8 s (5.4–6.0) | 1.1 s (0.9–1.5) | 25.4 s (24.9–27.0) |

Times are the median, with the range in brackets. Builds used Docker's cache.

A crash causes an outage because DeployHub waits for three failed checks, two seconds apart, before it rolls back. Fewer or faster checks shorten the outage, but make a rollback over a brief problem more likely.

The [evaluation plan](SPEC.md#10-evaluation-plan) asks for ten runs of each, and AWS results must be measured separately.

## Security

Building and running a repository runs its code on your computer. Only deploy repositories you trust. DeployHub limits the damage: containers have a read-only file system, no Linux capabilities, and limits on memory, processor and processes; ports are open to this computer only; and registration closes after the first account. This is not a sandbox for hostile code.

## Test it

```powershell
npm run test:docker   # needs Docker and MongoDB; about 90 seconds
```

The tests release a small app from a temporary Git repository to real containers, and remove everything afterwards.
