resource "aws_sns_topic" "alerts" {
  name = "${var.name}-alerts"
}

resource "aws_sns_topic_subscription" "email" {
  count = var.alert_email == null ? 0 : 1

  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

locals {
  # Errors from the app, and errors the load balancer returns itself, such as 503 with no healthy task.
  error_metrics = {
    app           = "HTTPCode_Target_5XX_Count"
    load-balancer = "HTTPCode_ELB_5XX_Count"
  }
}

resource "aws_cloudwatch_metric_alarm" "errors" {
  for_each = var.enable_alarms ? local.error_metrics : {}

  alarm_name          = "${var.name}-${each.key}-5xx"
  alarm_description   = "At least 5 server errors a minute for 2 minutes"
  namespace           = "AWS/ApplicationELB"
  metric_name         = each.value
  dimensions          = { LoadBalancer = var.load_balancer_arn_suffix }
  statistic           = "Sum"
  period              = 60
  evaluation_periods  = 2
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 5
  treat_missing_data  = "notBreaching" # no data means no errors
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
}

# An empty slot reports no data, so only a slot with failing tasks raises this.
resource "aws_cloudwatch_metric_alarm" "unhealthy" {
  for_each = var.enable_alarms ? toset(["blue", "green"]) : toset([])

  alarm_name          = "${var.name}-${each.key}-unhealthy"
  alarm_description   = "Tasks in the ${each.key} slot fail their health checks"
  namespace           = "AWS/ApplicationELB"
  metric_name         = "UnHealthyHostCount"
  dimensions          = { LoadBalancer = var.load_balancer_arn_suffix, TargetGroup = var.target_group_arn_suffixes[each.key] }
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 2
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
  ok_actions          = [aws_sns_topic.alerts.arn]
}
