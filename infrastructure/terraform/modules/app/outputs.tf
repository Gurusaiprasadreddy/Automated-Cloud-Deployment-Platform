output "deployment" {
  description = "What a deployment driver needs to release into the blue and green slots."
  value = {
    listener_rule_arn = one(aws_lb_listener_rule.app[*].arn)
    repository_url    = var.repository_url
    task_family       = aws_ecs_task_definition.app.family
    log_group         = aws_cloudwatch_log_group.app.name
    services          = { for slot, service in aws_ecs_service.slot : slot => service.name }
    target_group_arns = { for slot, group in aws_lb_target_group.slot : slot => group.arn }
    max_tasks         = var.max_tasks > 1 ? var.max_tasks : null
  }
}

output "target_group_arn_suffixes" {
  description = "Target group names as CloudWatch expects them."
  value       = { for slot, group in aws_lb_target_group.slot : slot => group.arn_suffix }
}

output "service_arns" {
  description = "ARNs of the blue and green services."
  value       = [for service in aws_ecs_service.slot : service.arn]
}

output "scalable_target_arns" {
  description = "ARNs of the scaling settings of both slots. Empty without automatic scaling."
  value       = [for target in aws_appautoscaling_target.slot : target.arn]
}

output "execution_role_arn" {
  description = "Role ECS uses to start tasks."
  value       = local.execution_role_arn
}

output "log_group_arn" {
  description = "Log group of both slots."
  value       = aws_cloudwatch_log_group.app.arn
}
