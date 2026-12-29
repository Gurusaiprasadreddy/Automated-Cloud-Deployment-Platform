output "github_variables" {
  description = "Add these under Settings > Secrets and variables > Actions > Variables."
  value = {
    AWS_REGION     = var.region
    AWS_ROLE_ARN   = aws_iam_role.ci.arn
    ECR_REPOSITORY = aws_ecr_repository.app.name
  }
}
