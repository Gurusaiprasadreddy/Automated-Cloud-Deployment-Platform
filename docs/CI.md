# Build pipeline

`.github/workflows/build.yml` runs on pushes to `main`, on pull requests, and when started by hand.

| Stage | Job | What it does | Needs AWS |
|---|---|---|---|
| 1 | Test DeployHub | Backend tests with MongoDB, dashboard build | No |
| 1 | Build and verify image | Sample app tests, Docker build, checks on the running container | No |
| 2 | Publish to Amazon ECR | Pushes the verified image, tagged with the full commit SHA | Yes |

Stage 2 is skipped until the three variables below exist. It never runs for pull requests or other branches. It publishes the exact image that stage 1 verified, without rebuilding it.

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

Do this in stage 4, when the AWS resources exist. No AWS access key is needed at any point.

**1. AWS resources**

- An ECR repository with **immutable tags**.
- An IAM OIDC provider with URL `https://token.actions.githubusercontent.com` and audience `sts.amazonaws.com`.
- An IAM role with the two policies below. Replace `ACCOUNT`, `REGION` and `REPOSITORY`.

Trust policy, which admits only the `main` branch of this repository:

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Federated": "arn:aws:iam::ACCOUNT:oidc-provider/token.actions.githubusercontent.com" },
    "Action": "sts:AssumeRoleWithWebIdentity",
    "Condition": {
      "StringEquals": {
        "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
        "token.actions.githubusercontent.com:sub": "repo:Gurusaiprasadreddy@144678203/Automated-Cloud-Deployment-Platform@1517019899:ref:refs/heads/main"
      }
    }
  }]
}
```

The numbers are GitHub's permanent IDs for the owner and the repository. [GitHub includes them](https://docs.github.com/en/actions/reference/security/oidc) for repositories created after 15 July 2026. Many guides show the older form without them, which would be refused here.

Permissions policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Effect": "Allow", "Action": "ecr:GetAuthorizationToken", "Resource": "*" },
    {
      "Effect": "Allow",
      "Action": [
        "ecr:BatchCheckLayerAvailability",
        "ecr:BatchGetImage",
        "ecr:CompleteLayerUpload",
        "ecr:InitiateLayerUpload",
        "ecr:PutImage",
        "ecr:UploadLayerPart"
      ],
      "Resource": "arn:aws:ecr:REGION:ACCOUNT:repository/REPOSITORY"
    }
  ]
}
```

**2. GitHub variables**

In the repository, open Settings > Secrets and variables > Actions > **Variables** and add:

| Variable | Example |
|---|---|
| `AWS_REGION` | `ap-south-1` |
| `AWS_ROLE_ARN` | `arn:aws:iam::123456789012:role/deployhub-ci` |
| `ECR_REPOSITORY` | `deployhub/sample-app` |

These are settings, not secrets. The role can only be used by a workflow on this repository's `main` branch.

**3. Publish**

Run the **Build** workflow from the Actions tab, or push to `main`. The run summary shows the image address. Running it again for the same commit does not push twice.
