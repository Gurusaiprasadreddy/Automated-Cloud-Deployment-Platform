# Runs offline: no AWS account is contacted.
mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_resource "aws_iam_openid_connect_provider" {
    defaults = { arn = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/deployhub-ci" }
  }
}

variables {
  alert_email     = "test@example.com"
  role_name       = "test"
  subject         = "repo:o@1/r@2:ref:refs/heads/main"
  repository_arns = ["arn:aws:ecr:ap-south-1:123456789012:repository/a"]
}

run "defaults" {
  command   = plan
  state_key = "defaults"

  assert {
    condition     = var.github_subject == "repo:Gurusaiprasadreddy@144678203/Automated-Cloud-Deployment-Platform@1517019899:ref:refs/heads/main"
    error_message = "Only the main branch of this repository may publish."
  }

  assert {
    condition     = output.github_variables.AWS_REGION == "ap-south-1" && length(module.github) == 1
    error_message = "The defaults must use ap-south-1 and create the GitHub role."
  }

  assert {
    condition     = aws_budgets_budget.monthly.limit_amount == "10" && aws_s3_bucket.state.bucket == "deployhub-state-123456789012"
    error_message = "The budget and state bucket must exist."
  }
}

run "github_role_can_be_left_out" {
  command   = plan
  state_key = "no_oidc"

  variables {
    enable_github_oidc = false
  }

  assert {
    condition     = length(module.github) == 0 && output.github_variables.AWS_ROLE_ARN == null
    error_message = "No role may be created."
  }
}

run "wildcard_subjects_are_refused" {
  command   = plan
  state_key = "wildcard"

  variables {
    github_subject = "repo:Gurusaiprasadreddy@144678203/*"
  }

  expect_failures = [var.github_subject]
}

run "github_role_is_least_privilege" {
  state_key = "github"

  module {
    source = "../modules/github-oidc"
  }

  assert {
    condition     = jsondecode(aws_iam_role.ci.assume_role_policy).Statement[0].Condition.StringEquals["token.actions.githubusercontent.com:sub"] == var.subject
    error_message = "The role must trust exactly the given subject."
  }

  assert {
    condition = alltrue([
      for s in jsondecode(aws_iam_role_policy.ci_push.policy).Statement :
      s.Action == "ecr:GetAuthorizationToken" || jsonencode(s.Resource) == jsonencode(var.repository_arns)
    ])
    error_message = "The role must only reach the given repositories."
  }
}

run "image_tags_are_immutable" {
  state_key = "registry"

  module {
    source = "../modules/registry"
  }

  variables {
    name = "deployhub/test"
  }

  assert {
    condition     = aws_ecr_repository.app.image_tag_mutability == "IMMUTABLE" && aws_ecr_repository.app.image_scanning_configuration[0].scan_on_push
    error_message = "Tags must be immutable and images scanned."
  }
}
