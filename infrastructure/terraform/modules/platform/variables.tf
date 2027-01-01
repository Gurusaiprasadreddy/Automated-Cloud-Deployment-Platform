variable "environment" {
  description = "Environment name, such as dev."
  type        = string
}

variable "vpc_cidr" {
  description = "IPv4 range of the VPC, a /16."
  type        = string
}

variable "region" {
  description = "AWS region for all resources."
  type        = string

}

variable "enable_load_balancer" {
  description = "Create the load balancer and its alarms. Billed by the hour."
  type        = bool
  default     = false
}

variable "enable_services" {
  description = "Create the blue and green services. Billed by the hour for each running task."
  type        = bool
  default     = false
}

variable "enable_nat_gateway" {
  description = "Create a NAT gateway and move tasks to the private subnets. Billed by the hour."
  type        = bool
  default     = false
}

variable "allowed_cidrs" {
  description = "IPv4 ranges that may open the load balancer. Limit it to your own address while testing."
  type        = list(string)
  default     = ["0.0.0.0/0"]
}

variable "alert_email" {
  description = "Address for alarm messages, or null for none."
  type        = string
  default     = null
}

variable "ecr_repository" {
  description = "ECR repository created by the foundation stack."
  type        = string
  default     = "deployhub/sample-app"
}

variable "initial_image_tag" {
  description = "Commit SHA of the first image. Null starts no tasks. Only used when the services are first created."
  type        = string
  default     = null
}

variable "max_tasks" {
  description = "Most tasks that automatic scaling may run. Each one is billed while it runs. 1 turns scaling off."
  type        = number
  default     = 3
}

variable "target_cpu_percent" {
  description = "Average CPU use that automatic scaling aims for. Lower it to show scaling with little traffic."
  type        = number
  default     = 50

  validation {
    condition     = var.target_cpu_percent >= 5 && var.target_cpu_percent <= 90
    error_message = "Use a value from 5 to 90."
  }
}

variable "existing_execution_role_arn" {
  description = "Existing role for starting tasks, for accounts that forbid creating roles, such as AWS Academy."
  type        = string
  default     = null
}

variable "log_retention_days" {
  description = "Days to keep application logs."
  type        = number
  default     = 14
}

variable "deletion_protection" {
  description = "Refuse to delete the load balancer."
  type        = bool
  default     = false
}

