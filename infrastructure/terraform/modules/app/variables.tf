variable "name" {
  description = "Application name, used in resource names."
  type        = string

  validation {
    # Target group names allow 32 characters, including the "-green" suffix.
    condition     = can(regex("^[a-z][a-z0-9-]{0,24}[a-z0-9]$", var.name))
    error_message = "Use 2 to 26 lowercase letters, digits and hyphens, starting with a letter."
  }
}

variable "region" {
  description = "Region of the log group."
  type        = string
}

variable "cluster_arn" {
  description = "ECS cluster to run in."
  type        = string
}

variable "vpc_id" {
  description = "VPC of the load balancer and tasks."
  type        = string
}

variable "subnet_ids" {
  description = "Public subnets for the tasks."
  type        = list(string)
}

variable "alb_security_group_id" {
  description = "Only this security group may reach the tasks."
  type        = string
}

variable "listener_arn" {
  description = "Load balancer listener that receives the app's rule."
  type        = string
}

variable "listener_priority" {
  description = "Priority of the app's rule. Must be unique on the listener."
  type        = number
}

variable "hostnames" {
  description = "Host names that lead to this app. Empty means all requests, which suits a single app without a domain."
  type        = list(string)
  default     = []
}

variable "repository_url" {
  description = "ECR repository URL."
  type        = string
}

variable "repository_arn" {
  description = "ECR repository ARN."
  type        = string
}

variable "initial_image_tag" {
  description = "Image tag for the first release, or null to start with no tasks."
  type        = string
  default     = null
}

variable "container_port" {
  description = "Port the container listens on."
  type        = number
  default     = 3000
}

variable "health_path" {
  description = "Path that returns 200 when the app is ready."
  type        = string
  default     = "/health"
}

variable "cpu" {
  description = "Fargate CPU units per task."
  type        = number
  default     = 256
}

variable "memory" {
  description = "Memory per task in MiB."
  type        = number
  default     = 512
}
