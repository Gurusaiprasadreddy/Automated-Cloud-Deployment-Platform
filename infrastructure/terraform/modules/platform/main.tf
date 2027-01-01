# One complete environment. Everything billed by the hour is behind a switch that is off by default.

locals {
  name = "deployhub-${var.environment}"
}

data "aws_ecr_repository" "sample" {
  name = var.ecr_repository
}

module "network" {
  source = "../network"

  name               = local.name
  cidr_block         = var.vpc_cidr
  enable_nat_gateway = var.enable_nat_gateway
}

module "load_balancer" {
  source = "../load-balancer"
  count  = var.enable_load_balancer ? 1 : 0

  name                = local.name
  vpc_id              = module.network.vpc_id
  vpc_cidr            = module.network.vpc_cidr
  subnet_ids          = module.network.public_subnet_ids
  allowed_cidrs       = var.allowed_cidrs
  deletion_protection = var.deletion_protection
}

resource "aws_ecs_cluster" "main" {
  name = local.name
}

module "sample_app" {
  source = "../app"

  name                        = "sample-app-${var.environment}"
  region                      = var.region
  cluster_arn                 = aws_ecs_cluster.main.arn
  vpc_id                      = module.network.vpc_id
  subnet_ids                  = var.enable_nat_gateway ? module.network.private_subnet_ids : module.network.public_subnet_ids
  assign_public_ip            = !var.enable_nat_gateway
  enable_load_balancer        = var.enable_load_balancer
  enable_services             = var.enable_services
  alb_security_group_id       = one(module.load_balancer[*].security_group_id)
  listener_arn                = one(module.load_balancer[*].listener_arn)
  listener_priority           = 100
  repository_url              = data.aws_ecr_repository.sample.repository_url
  repository_arn              = data.aws_ecr_repository.sample.arn
  initial_image_tag           = var.initial_image_tag
  max_tasks                   = var.max_tasks
  target_cpu_percent          = var.target_cpu_percent
  log_retention_days          = var.log_retention_days
  existing_execution_role_arn = var.existing_execution_role_arn
}

module "monitoring" {
  source = "../monitoring"

  name                      = local.name
  alert_email               = var.alert_email
  enable_alarms             = var.enable_load_balancer
  load_balancer_arn_suffix  = one(module.load_balancer[*].arn_suffix)
  target_group_arn_suffixes = module.sample_app.target_group_arn_suffixes
}

# Needs services to release to, and an account that allows creating roles.
module "deployer" {
  source = "../deployer"
  count  = var.enable_services && var.existing_execution_role_arn == null ? 1 : 0

  name                 = "${local.name}-deployer"
  service_arns         = module.sample_app.service_arns
  scalable_target_arns = module.sample_app.scalable_target_arns
  listener_rule_arn    = module.sample_app.deployment.listener_rule_arn
  task_family          = module.sample_app.deployment.task_family
  execution_role_arn   = module.sample_app.execution_role_arn
  repository_arn       = data.aws_ecr_repository.sample.arn
  alerts_topic_arn     = module.monitoring.topic_arn
  log_group_arn        = module.sample_app.log_group_arn
}
