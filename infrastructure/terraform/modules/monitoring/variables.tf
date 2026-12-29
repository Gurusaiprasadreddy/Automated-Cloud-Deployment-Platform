variable "name" {
  description = "Prefix for alarm names."
  type        = string
}

variable "alert_email" {
  description = "Address for alarm messages, or null for none. AWS sends a confirmation link first."
  type        = string
  default     = null
}

variable "enable_alarms" {
  description = "Create the load balancer alarms."
  type        = bool
  default     = false
}

variable "load_balancer_arn_suffix" {
  description = "Load balancer to watch."
  type        = string
  default     = null
}

variable "target_group_arn_suffixes" {
  description = "Target group of each slot."
  type        = map(string)
}

