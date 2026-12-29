variable "region" {
  description = "AWS region for all resources."
  type        = string
  default     = "ap-south-1"
}

variable "alert_email" {
  description = "Address that receives budget alerts."
  type        = string

  validation {
    condition     = can(regex("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$", var.alert_email))
    error_message = "Enter a valid email address."
  }
}

variable "monthly_budget_usd" {
  description = "Monthly spending, in US dollars, that alerts are based on. Alerts do not stop spending."
  type        = number
  default     = 10

  validation {
    condition     = var.monthly_budget_usd > 0
    error_message = "The budget must be more than 0."
  }
}

variable "ecr_repository" {
  description = "Name of the ECR repository for the sample app."
  type        = string
  default     = "deployhub/sample-app"
}

variable "github_subject" {
  description = "OIDC subject allowed to publish images. The numbers are GitHub's permanent owner and repository IDs."
  type        = string
  default     = "repo:Gurusaiprasadreddy@144678203/Automated-Cloud-Deployment-Platform@1517019899:ref:refs/heads/main"

  validation {
    condition     = can(regex("^repo:[^*?]+:ref:refs/heads/[^*?]+$", var.github_subject))
    error_message = "Name one repository and one branch, without wildcards."
  }
}

variable "enable_github_oidc" {
  description = "Create the GitHub Actions role. Turn off in accounts that forbid creating roles, such as AWS Academy."
  type        = bool
  default     = true
}
