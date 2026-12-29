variable "name" {
  description = "Repository name."
  type        = string
}

variable "max_images" {
  description = "Newest images to keep. Older versions can no longer be redeployed."
  type        = number
  default     = 20
}

