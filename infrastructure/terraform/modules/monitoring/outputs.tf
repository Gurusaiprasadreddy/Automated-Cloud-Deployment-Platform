output "topic_arn" {
  description = "SNS topic for alerts."
  value       = aws_sns_topic.alerts.arn
}
