output "github_variables" {
  description = "Add these under Settings > Secrets and variables > Actions > Variables."
  value = {
    AWS_REGION     = var.region
    AWS_ROLE_ARN   = one(module.github[*].role_arn)
    ECR_REPOSITORY = module.registry.name
  }
}

output "state_bucket" {
  description = "Bucket name for backend.hcl in each environment."
  value       = aws_s3_bucket.state.id
}
