module "platform" {
  source = "../../modules/platform"

  environment         = "dev"
  vpc_cidr            = "10.20.0.0/16"
  log_retention_days  = 14
  deletion_protection = false

  region                      = var.region
  enable_load_balancer        = var.enable_load_balancer
  enable_services             = var.enable_services
  enable_nat_gateway          = var.enable_nat_gateway
  allowed_cidrs               = var.allowed_cidrs
  alert_email                 = var.alert_email
  ecr_repository              = var.ecr_repository
  initial_image_tag           = var.initial_image_tag
  max_tasks                   = var.max_tasks
  target_cpu_percent          = var.target_cpu_percent
  existing_execution_role_arn = var.existing_execution_role_arn
}
