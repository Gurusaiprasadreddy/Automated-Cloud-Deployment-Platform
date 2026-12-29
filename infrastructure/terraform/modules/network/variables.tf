variable "name" {
  description = "Prefix for resource names."
  type        = string
}

variable "cidr_block" {
  description = "IPv4 range of the VPC, a /16."
  type        = string
}

variable "enable_nat_gateway" {
  description = "Create a NAT gateway so private subnets can reach the internet. Billed by the hour."
  type        = bool
  default     = false
}

