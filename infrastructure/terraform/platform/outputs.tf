output "url" {
  description = "Public address of the sample app."
  value       = "http://${aws_lb.main.dns_name}"
}

output "sample_app" {
  description = "Identifiers the DeployHub AWS driver will need in stage 5."
  value       = merge(module.sample_app.deployment, { cluster = aws_ecs_cluster.main.name })
}
