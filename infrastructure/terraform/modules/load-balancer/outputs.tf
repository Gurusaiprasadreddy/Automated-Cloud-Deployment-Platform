output "listener_arn" {
  description = "HTTP listener for application rules."
  value       = aws_lb_listener.http.arn
}

output "security_group_id" {
  description = "Security group of the load balancer."
  value       = aws_security_group.alb.id
}

output "dns_name" {
  description = "Public host name."
  value       = aws_lb.main.dns_name
}

output "arn_suffix" {
  description = "Load balancer name as CloudWatch expects it."
  value       = aws_lb.main.arn_suffix
}
