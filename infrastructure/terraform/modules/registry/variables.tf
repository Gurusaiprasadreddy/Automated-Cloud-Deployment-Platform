variable "name" {
  description = "Repository name."
  type        = string
}

variable "max_images" {
  description = "Newest images to keep. Older versions can no longer be started, so the live one must stay within this number. Each push counts as three: the tagged image and its two parts."
  type        = number
  default     = 60
}

