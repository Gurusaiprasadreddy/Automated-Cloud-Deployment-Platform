output "deployment" {
  description = "What a deployment driver needs to release into the blue and green slots."
  value = {
    listener_rule_arn = one(aws_lb_listener_rule.app[*].arn)
    task_family       = aws_ecs_task_definition.app.family
    log_group         = aws_cloudwatch_log_group.app.name
    services          = { for slot, service in aws_ecs_service.slot : slot => service.name }
    target_group_arns = { for slot, group in aws_lb_target_group.slot : slot => group.arn }
  }
}

output "target_group_arn_suffixes" {
  description = "Target group names as CloudWatch expects them."
  value       = { for slot, group in aws_lb_target_group.slot : slot => group.arn_suffix }
}
