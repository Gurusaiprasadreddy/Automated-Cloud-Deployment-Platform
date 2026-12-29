output "role_arn" {
  description = "Role for the AWS_ROLE_ARN variable on GitHub."
  value       = aws_iam_role.ci.arn
}
