# AWS infrastructure

Terraform code in `infrastructure/terraform`, for region `ap-south-1` (Mumbai). It is validated, tested offline and scanned for security problems. **It has not been applied: no AWS resources exist yet.**

## Structure

```text
infrastructure/terraform/
├── foundation/           budget alert, state bucket, image registry, GitHub role
├── environments/
│   ├── dev/              10.20.0.0/16, logs kept 14 days
│   └── prod/             10.30.0.0/16, logs kept 90 days, load balancer protected from deletion
├── modules/
│   ├── platform/         one complete environment, built from the modules below
│   ├── network/          VPC, public and private subnets, routes, optional NAT gateway
│   ├── load-balancer/    Application Load Balancer, listener, security group
│   ├── app/              target groups, traffic rule, task definition, services, role, logs
│   ├── monitoring/       SNS topic and CloudWatch alarms
│   ├── deployer/         role that lets DeployHub release one application
│   ├── registry/         ECR repository and its lifecycle policy
│   └── github-oidc/      sign-in and role for GitHub Actions
└── .trivyignore          accepted security findings, each with a reason
```

`foundation` is created once and kept. Each environment has its own folder, variables and state file, so a change to `dev` cannot touch `prod`. Every resource that supports tags carries `Project`, `ManagedBy` and either `Stack` or `Environment`.

```mermaid
flowchart LR
  V[Visitors] --> ALB[Load balancer]
  subgraph VPC
    ALB -->|100%| B[Blue service]
    ALB -->|0%| G[Green service]
  end
  GA[GitHub Actions] -->|OIDC| ECR[ECR]
  ECR --> B & G
  B & G --> L[CloudWatch Logs]
  ALB --> A[Alarms] --> SNS[SNS email]
```

## What costs money

Everything billed by the hour is **off by default**, behind a switch in `terraform.tfvars`:

| Switch | Creates | List price in Mumbai, December 2026, before tax |
|---|---|---|
| `enable_load_balancer` | Load balancer, its traffic rule and four alarms | 0.0239 dollars an hour, plus two public addresses at 0.005 each |
| `enable_services` | Blue and green services | 0.0130 dollars an hour for each running task, plus 0.005 for its public address |
| `enable_nat_gateway` | NAT gateway; tasks move to the private subnets | Hourly and per GB. Check the current price first |

With the first two on and one task running, the total is about 0.05 dollars an hour, or 38 a month if left on. With all three off, an environment has no hourly charges. Stored images, state files and logs cost a small amount.

- `max_tasks` (3 by default) limits automatic scaling. The rules are free, but every added task is billed while it runs.
- The services need the load balancer. Terraform refuses `enable_services` on its own.
- The load balancer needs two availability zones. Subnets in the second zone are free.
- Without a NAT gateway, tasks run in the public subnets with a public address. Their security group admits only the load balancer.
- **Budget alerts warn; they do not stop spending.** AWS billing data can be hours old.

## Before you start

1. Install Terraform 1.11 or later: `winget install Hashicorp.Terraform`, then open a new terminal.
2. Sign the AWS CLI in with an IAM Identity Center or IAM user, not the root user. Check it with `aws sts get-caller-identity`.

**Never put AWS keys in these files, in GitHub or in a chat.**

## 1. Foundation

This creates the budget alert before anything that is billed by the hour.

```powershell
cd infrastructure/terraform/foundation
copy terraform.tfvars.example terraform.tfvars   # enter your email address
terraform init
terraform plan -out=tfplan
terraform apply tfplan
```

Afterwards:

1. Add the three `github_variables` on GitHub under Settings > Secrets and variables > Actions > **Variables**.
2. Run the **Build** workflow, which publishes the first image. See [CI.md](CI.md).

If the account already has the GitHub identity provider, `apply` reports that it exists. Import it and apply again:

```powershell
terraform import 'module.github[0].aws_iam_openid_connect_provider.github' arn:aws:iam::ACCOUNT:oidc-provider/token.actions.githubusercontent.com
```

## 2. An environment

```powershell
cd ../environments/dev
copy backend.hcl.example backend.hcl             # enter the state_bucket output from step 1
copy terraform.tfvars.example terraform.tfvars
terraform init -backend-config="backend.hcl"
terraform plan -out=tfplan
terraform apply tfplan
```

This creates the free parts. To run the application, set `enable_load_balancer` and `enable_services` to `true` and `initial_image_tag` to a published commit SHA, then plan and apply again. Open the printed `url` with `/api/version` at the end; it can take a few minutes to answer.

To let DeployHub make the releases, continue with [AWS-DRIVER.md](AWS-DRIVER.md).

`initial_image_tag` only counts when the services are first created. Afterwards DeployHub controls the image, the number of tasks and the traffic split, and Terraform leaves them alone.

## 3. Stop the charges

Set the three switches to `false`, then plan and apply. To remove the whole environment, run `terraform destroy`. For `prod`, first turn off `deletion_protection` in `main.tf` and apply.

Check the AWS console under EC2 > Load Balancers and under ECS to confirm that nothing remains.

## State files

- `dev` and `prod` keep their state in the S3 bucket, with locking and version history.
- `foundation` creates that bucket, so its own state is the local file `foundation/terraform.tfstate`. Git ignores it. Keep a private copy: without it, Terraform can no longer manage those resources.

## AWS Academy Learner Lab

A Learner Lab account cannot run the design unchanged. This was checked on one lab account in December 2026, using read-only requests:

| Needed | Learner Lab |
|---|---|
| Region `ap-south-1` | Denied. `us-east-1` and `us-west-2` work |
| Create IAM roles, and GitHub sign-in through OIDC | Denied, so GitHub Actions cannot publish images |
| ECS, ECR, load balancer | Allowed in `us-east-1` |

These settings adapt the code. The `foundation` settings were checked with `terraform plan` on the lab account; the `dev` settings have only been tested offline. Nothing was applied:

```hcl
# foundation/terraform.tfvars
region             = "us-east-1"
enable_github_oidc = false
```

```hcl
# environments/dev/terraform.tfvars
region                      = "us-east-1"
existing_execution_role_arn = "arn:aws:iam::ACCOUNT:role/LabRole"
```

Also set `region` in `backend.hcl`. Images must then be pushed from your computer with `docker push`.

## Checks

Run these in `foundation` or an environment folder. They need no AWS account:

```powershell
terraform fmt -check -recursive
terraform init -backend=false
terraform validate
terraform test
```

GitHub Actions runs them for every push to `main` and every pull request, together with a Trivy security scan that has every switch turned on. The tests use a mocked provider, so they cannot show that AWS accepts the configuration. Only `apply` can.

The scan passes with seven rules ignored. The reasons are in `.trivyignore`; the main ones are HTTP without HTTPS, which needs a domain name, and no VPC flow logs. Do not send real passwords or personal data to the sample app.
