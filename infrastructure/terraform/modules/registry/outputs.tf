output "name" {
  description = "Repository name."
  value       = aws_ecr_repository.app.name
}

output "arn" {
  description = "Repository ARN."
  value       = aws_ecr_repository.app.arn
}
