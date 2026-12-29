variable "region" {
  description = "AWS region for all resources."
  type        = string
  default     = "ap-south-1"
}

variable "allowed_cidrs" {
  description = "IPv4 ranges that may open the load balancer. Limit it to your own address while testing."
  type        = list(string)
  default     = ["0.0.0.0/0"]
}

variable "ecr_repository" {
  description = "ECR repository created by the foundation stack."
  type        = string
  default     = "deployhub/sample-app"
}

variable "initial_image_tag" {
  description = "Commit SHA of the image to start with. Leave null to create the services with no running tasks. Only used when the services are first created."
  type        = string
  default     = null
}
