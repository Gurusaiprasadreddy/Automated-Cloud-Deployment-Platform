terraform {
  required_version = ">= 1.11"

  # The bucket and region come from backend.hcl. See docs/INFRASTRUCTURE.md.
  backend "s3" {
    key          = "prod/terraform.tfstate"
    encrypt      = true
    use_lockfile = true
  }

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.75"
    }
  }
}

provider "aws" {
  region = var.region

  default_tags {
    tags = {
      Project     = "DeployHub"
      Environment = "prod"
      ManagedBy   = "Terraform"
    }
  }
}
