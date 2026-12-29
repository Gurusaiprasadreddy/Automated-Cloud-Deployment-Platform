# AWS infrastructure

Terraform code in `infrastructure/terraform`, for region `ap-south-1` (Mumbai). It has been validated and tested offline. **It has not yet been applied to an AWS account.**

| Stack | Contents | Cost | When to destroy |
|---|---|---|---|
| `foundation` | Budget alert, ECR repository, GitHub sign-in, CI role | Image storage only | Keep it |
| `platform` | Network, load balancer, ECS cluster, blue and green services | By the hour | After every session |

Keeping them apart means destroying `platform` does not delete your images or break the GitHub setup.

## What `platform` costs

List prices for Mumbai in December 2026, before tax, with one running task:

| Item | US dollars per hour |
|---|---|
| Application Load Balancer | 0.0239 |
| Fargate task, 0.25 vCPU and 0.5 GB | 0.0130 |
| Three public IPv4 addresses at 0.005 each | 0.0150 |
| **Total** | **about 0.05** |

That is about 1.25 dollars a day, or 38 a month if left running. Traffic, logs and a second task during releases add a little. Check current prices before relying on this.

## Before you start

1. Install Terraform 1.11 or later: `winget install Hashicorp.Terraform`, then open a new terminal.
2. Sign the AWS CLI in with an IAM Identity Center or IAM user, not the root user. Check it with `aws sts get-caller-identity`.

## 1. Create the foundation

```powershell
cd infrastructure/terraform/foundation
copy terraform.tfvars.example terraform.tfvars   # then enter your email address
terraform init
terraform plan
terraform apply
```

If your account already has the GitHub identity provider, `apply` reports that it exists. Import it, then apply again:

```powershell
terraform import aws_iam_openid_connect_provider.github arn:aws:iam::ACCOUNT:oidc-provider/token.actions.githubusercontent.com
```

`apply` prints `github_variables`. Add the three values on GitHub under Settings > Secrets and variables > Actions > **Variables**. Then run the **Build** workflow, which publishes the first image. See [CI.md](CI.md).

## 2. Create the platform

```powershell
cd ../platform
copy terraform.tfvars.example terraform.tfvars   # enter the published commit SHA and your IP address
terraform init
terraform plan
terraform apply
```

Open the printed `url` with `/api/version` at the end. It can take a few minutes to answer. The commit shown should match the image.

`initial_image_tag` only counts when the services are first created. Afterwards DeployHub controls the image, the number of tasks and the traffic split, and Terraform leaves them alone.

## 3. Destroy the platform after each session

```powershell
terraform destroy
```

Afterwards, look in the AWS console under EC2 > Load Balancers and under ECS to confirm that nothing remains.

## Good to know

- **State files.** Terraform records what it created in `terraform.tfstate` in each stack's folder. Git ignores these files. Do not delete them while resources exist, or Terraform can no longer find and destroy them. Working from several computers would need a shared S3 backend.
- **HTTP only.** HTTPS needs a domain name. Do not send real passwords or personal data to the sample app.
- **Image limit.** The registry keeps the newest 20 images. Older versions can no longer be redeployed.
- **Budget alerts warn; they do not stop spending.** AWS billing data can be hours old, so destroying the platform is what limits cost.

## Check the code without AWS

In either stack's folder:

```powershell
terraform init -backend=false
terraform validate
terraform test
```

The tests use a mocked provider. They check, for example, that only `main` can publish images, that tasks accept traffic only from the load balancer, and that the first release goes to blue. They cannot show that AWS accepts the configuration; only `apply` can.
