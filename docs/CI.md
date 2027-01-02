# Build pipeline

`.github/workflows/build.yml` runs on pushes to `main`, on pull requests, and when started by hand.

| Stage | Job | What it does | Needs AWS |
|---|---|---|---|
| 1 | Test DeployHub | Backend tests with MongoDB, dashboard build | No |
| 1 | Test local Docker releases | Releases, failures and rollbacks with real containers ([details](LOCAL-DOCKER.md)) | No |
| 1 | Build and verify image | Sample app tests, Docker build, checks on the running container | No |
| 1 | Check Terraform | Format, validation and offline tests of the foundation, dev and prod | No |
| 1 | Scan Terraform | Security scan with every resource switched on | No |
| 2 | Publish to Amazon ECR | Pushes the verified image, tagged with the full commit SHA | Yes |

Stage 2 is skipped until three GitHub variables exist. It never runs for pull requests or other branches. It publishes the exact image that stage 1 verified, without rebuilding it.

## Visitor test

`.github/workflows/visitor-test.yml` measures what visitors see while DeployHub releases to AWS. It runs on GitHub's computers, so your own connection cannot distort the result. It only starts by hand:

1. Switch the environment on and copy the `url` output of Terraform.
2. On GitHub, open Actions > **Visitor test** > **Run workflow**, paste the address and choose the minutes, up to 150.
3. Start the releases in DeployHub once the log says so.

It sends about 14 requests a second: 10 over new connections and 4 over connections that stay open. The run summary shows failed requests, the longest outage, response times and when each version first answered. Every request is in the `visitor-test.csv` artifact. Requests to example.com serve as a control: if those fail too, the test's own network had trouble.

Failed requests do not fail the run, because they are the result. The address must be an AWS load balancer. **The repository is public, so the address is visible to anyone who reads the run.**

## High-traffic test

`.github/workflows/load-test.yml` shows automatic scaling. Start it by hand like the visitor test, with the same address. It sends a tenth of the chosen rate for one minute, half for two minutes, the full rate for the minutes chosen, and a tenth again. The defaults take 14 minutes and reach 500 requests a second. At higher rates the test itself dropped requests when tried on a laptop.

The run summary shows the response time and failures of every minute. The number of tasks is in DeployHub's **Healthy tasks** chart. AWS needs a few minutes of high CPU use before it adds a task, and about 15 quiet minutes before it removes one.

The first run on AWS sent 300 requests a second to one task. None of 201,600 failed, and the CPU stayed near 15%, so nothing was scaled.

**The second run showed scaling**, with the threshold lowered to 15% and 500 requests a second:

| Time (UTC) | Tasks | What happened |
|---|---|---|
| 20:24:33 | 1 | Test started |
| 20:30:19 | 1 | AWS asked for 3 tasks, about 5 minutes after the CPU passed 15% |
| 20:30:49 | 3 | All running. CPU use fell from 49% to about 20% for each |
| 20:38:33 | 3 | Test ended |
| 20:55:01 | 2 | AWS began to remove tasks, 16 minutes later |
| 20:58:01 | 1 | Back to normal |

The typical response time stayed at 216 to 219 ms. 14 of 336,000 requests failed, all as dropped connections; AWS counted no server errors. The two runs used very different amounts of CPU for each request, so they do not show the app's capacity. Data: [aws-step4-2027-01-01.csv](results/aws-step4-2027-01-01.csv).

To repeat it, set `target_cpu_percent` to 15 in the environment's Terraform settings; the normal value is 50. "Not sent, too many waiting" in the summary means the test itself reached its limit.

## Sample application

`sample-app/` is the Express application that DeployHub will deploy.

| Endpoint | Response |
|---|---|
| `GET /health` | 200 while running, 503 while shutting down |
| `GET /api/version` | Name, version and the commit the image was built from |

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | Port to listen on |
| `LOG_LEVEL` | `info` | `debug` also logs passing health checks |
| `SHUTDOWN_TIMEOUT_MS` | `10000` | Time open requests get to finish after SIGTERM |
| `GIT_SHA` | `local` | Set by the image build |

Logs are one JSON object per line, ready for CloudWatch Logs.

## Run it locally

```powershell
cd sample-app
npm ci
npm test
npm start                                  # http://localhost:3000/health

docker build --build-arg GIT_SHA=local-test -t sample-app:local .
docker run --rm -p 3000:3000 sample-app:local
```

To run the same container checks as the pipeline, use Git Bash:

```bash
bash scripts/verify-image.sh sample-app:local local-test
```

**If `npm ci` hangs during `docker build`,** containers may be unable to resolve names. Test with `docker run --rm node:24-alpine nslookup registry.npmjs.org`. If that fails, look at the `dns` entry in Docker Desktop under Settings > Docker Engine. Some networks block public DNS servers such as 8.8.8.8. Removing the entry makes Docker use the computer's own DNS.

## Turn on publishing to ECR

No AWS access key is stored on GitHub. The workflow proves its identity to AWS and receives credentials that expire.

1. Create the `foundation` stack as described in [INFRASTRUCTURE.md](INFRASTRUCTURE.md). It creates the repository and a role that only this repository's `main` branch can use.
2. Add its three `github_variables` on GitHub under Settings > Secrets and variables > Actions > **Variables**: `AWS_REGION`, `AWS_ROLE_ARN` and `ECR_REPOSITORY`. They are settings, not secrets.
3. Run the **Build** workflow from the Actions tab, or push to `main`. The run summary shows the image address. Running it again for the same commit does not push twice.

The role trusts a subject that contains numbers, such as `repo:Owner@123/Repo@456:ref:refs/heads/main`. They are GitHub's permanent IDs, which [GitHub includes](https://docs.github.com/en/actions/reference/security/oidc) for repositories created after 15 July 2026. Many guides show the older form without them, which would be refused here.
