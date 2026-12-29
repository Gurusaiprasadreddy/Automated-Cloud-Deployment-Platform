variable "role_name" {
  description = "Name of the role GitHub Actions uses."
  type        = string
}

variable "subject" {
  description = "Exact OIDC subject that may use the role."
  type        = string
}

variable "repository_arns" {
  description = "ECR repositories the role may push to."
  type        = list(string)
}

