output "url" {
  description = "Public address of the sample app, or null without a load balancer."
  value       = one([for lb in module.load_balancer : "http://${lb.dns_name}"])
}

output "sample_app" {
  description = "Identifiers the DeployHub AWS driver will need in stage 5."
  value       = merge(module.sample_app.deployment, { cluster = aws_ecs_cluster.main.name })
}

output "billed_by_the_hour" {
  description = "Resources that cost money for as long as they exist."
  value = compact([
    var.enable_load_balancer ? "load balancer" : "",
    var.enable_services ? "ECS tasks, while running" : "",
    var.enable_nat_gateway ? "NAT gateway" : "",
  ])
}
