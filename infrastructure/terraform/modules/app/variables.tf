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
  description = "Subnets for the tasks."
  type        = list(string)
}

variable "alb_security_group_id" {
  description = "Only this security group may reach the tasks. Null closes the tasks to all inbound traffic."
  type        = string
  default     = null
}

variable "listener_arn" {
  description = "Load balancer listener that receives the app's rule. Needed when enable_load_balancer is true."
  type        = string
  default     = null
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

variable "enable_load_balancer" {
  description = "Route traffic from the load balancer to the slots."
  type        = bool
  default     = false
}

variable "enable_services" {
  description = "Create the blue and green ECS services."
  type        = bool
  default     = false

  validation {
    condition     = !var.enable_services || var.enable_load_balancer
    error_message = "The services need the load balancer. Set enable_load_balancer to true as well."
  }
}

variable "max_tasks" {
  description = "Most tasks that automatic scaling may run in the slot with traffic. 1 turns scaling off."
  type        = number
  default     = 1

  validation {
    condition     = var.max_tasks >= 1 && var.max_tasks <= 20 && floor(var.max_tasks) == var.max_tasks
    error_message = "Use a whole number from 1 to 20."
  }
}

variable "target_cpu_percent" {
  description = "Average CPU use that automatic scaling aims for."
  type        = number
  default     = 50
}

variable "assign_public_ip" {
  description = "Give tasks a public address. Needed to pull images from public subnets."
  type        = bool
}

variable "log_retention_days" {
  description = "Days to keep logs."
  type        = number
  default     = 14
}

variable "existing_execution_role_arn" {
  description = "Role for ECS to start tasks with, for accounts that forbid creating roles. Null creates a least-privilege role."
  type        = string
  default     = null
}
