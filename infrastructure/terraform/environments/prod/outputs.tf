output "url" {
  description = "Public address of the sample app, or null without a load balancer."
  value       = module.platform.url
}

output "sample_app" {
  description = "Identifiers to paste into the DeployHub project settings."
  value       = module.platform.sample_app
}

output "billed_by_the_hour" {
  description = "Resources that cost money for as long as they exist."
  value       = module.platform.billed_by_the_hour
}

output "deployer_role_arn" {
  description = "Role for DeployHub's AWS profile, or null when the services are off."
  value       = module.platform.deployer_role_arn
}
