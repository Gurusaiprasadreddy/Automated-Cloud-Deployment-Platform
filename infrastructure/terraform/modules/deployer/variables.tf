variable "name" {
  description = "Name of the role."
  type        = string
}

variable "service_arns" {
  description = "ECS services the role may update."
  type        = list(string)
}

variable "listener_rule_arn" {
  description = "Load balancer rule the role may change."
  type        = string
}

variable "task_family" {
  description = "Task definition family the role may add revisions to."
  type        = string
}

variable "execution_role_arn" {
  description = "Role that new task definitions may use."
  type        = string
}

variable "repository_arn" {
  description = "ECR repository the role may read."
  type        = string
}
