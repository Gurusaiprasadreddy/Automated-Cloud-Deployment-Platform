# DeployHub

DeployHub deploys applications from GitHub using blue-green releases. It checks each new version before and after it receives traffic, and returns to the previous version when a check fails.

**Current state:** the platform, dashboard and release engine work. Deployments run on a **simulator** by default, or for real in [Docker on your computer](docs/LOCAL-DOCKER.md), which is free. The Terraform code has built a real AWS environment. The AWS driver has [released and rolled back](docs/AWS-DRIVER.md) there, after a first attempt that failed. In 30 measured releases, all 20 broken versions were rolled back. Versions that never became healthy did not reach visitors; a crash after going live caused failed requests for about 24 seconds. See the [roadmap](docs/SPEC.md#9-roadmap).

## Run it

You need Node.js 22 or later and MongoDB on `127.0.0.1:27017`.

```powershell
npm install
npm run setup -w backend   # creates backend/.env with random secrets
npm run dev                # API on :4000, dashboard on http://localhost:5173
```

Create an account and a project, then press **Deploy**. The **Scenario** menu makes a release fail its build, fail its health checks, or crash after going live. Make one healthy release first, so there is a version to roll back to.

## Test it

```powershell
npm test        # needs MongoDB; uses temporary databases and removes them
npm run build
npm run test:docker   # optional: real releases to local containers; needs Docker
```

Set `TEST_MONGODB_URI` to test against another MongoDB server.

## Receive real GitHub pushes

On AWS this is optional, because DeployHub finds new images by itself. Otherwise GitHub must be able to reach the API. Start a tunnel to port 4000, set `PUBLIC_URL` in `backend/.env` to the tunnel's address and restart. The project's **Settings** tab shows the webhook values to enter on GitHub. A push then starts a deployment.

## Release to Docker on your computer

Real builds, containers, traffic switching and downtime measurements, without a cloud account. See [docs/LOCAL-DOCKER.md](docs/LOCAL-DOCKER.md).

## Monitoring and self-repair

DeployHub watches the live version, raises alerts, shows charts and logs, and replaces a version that stops working. See [docs/MONITORING.md](docs/MONITORING.md).

## Release to AWS

See [docs/AWS-DRIVER.md](docs/AWS-DRIVER.md).

## Sample app and build pipeline

`sample-app/` is the containerised application DeployHub will deploy. GitHub Actions tests it, builds its image and checks the running container. See [docs/CI.md](docs/CI.md) for local commands and for turning on Amazon ECR publishing.

## AWS infrastructure

[docs/INFRASTRUCTURE.md](docs/INFRASTRUCTURE.md) explains how to create it, what it costs and how to remove it.

## Layout

| Path | Contents |
|---|---|
| `backend/src/deployment-engine/` | Release state machine, rollback and drivers |
| `backend/src/github-integration/` | Webhook receiver |
| `backend/src/routes/`, `models/` | REST API and MongoDB schemas |
| `frontend/src/` | React dashboard |
| `sample-app/` | Example application, Dockerfile and image checks |
| `.github/workflows/build.yml` | Build pipeline |
| `infrastructure/terraform/` | AWS code: `foundation`, `dev` and `prod` environments, and shared modules |
| `docs/` | [Specification](docs/SPEC.md), [pipeline guide](docs/CI.md), [monitoring guide](docs/MONITORING.md), measured results and [infrastructure guide](docs/INFRASTRUCTURE.md) |
