# Runs offline: no AWS account is contacted.
mock_provider "aws" {
  mock_resource "aws_iam_openid_connect_provider" {
    defaults = { arn = "arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com" }
  }
  mock_resource "aws_ecr_repository" {
    defaults = { arn = "arn:aws:ecr:ap-south-1:123456789012:repository/deployhub/sample-app" }
  }
}

variables {
  alert_email = "test@example.com"
}

run "only_main_of_this_repository_can_publish" {
  assert {
    condition     = jsondecode(aws_iam_role.ci.assume_role_policy).Statement[0].Condition.StringEquals["token.actions.githubusercontent.com:sub"] == "repo:Gurusaiprasadreddy@144678203/Automated-Cloud-Deployment-Platform@1517019899:ref:refs/heads/main"
    error_message = "The CI role must trust exactly one repository and branch."
  }

  assert {
    condition = alltrue([
      for s in jsondecode(aws_iam_role_policy.ci_push.policy).Statement :
      s.Resource == aws_ecr_repository.app.arn || s.Action == "ecr:GetAuthorizationToken"
    ])
    error_message = "The CI role must only reach its own repository."
  }

  assert {
    condition     = aws_ecr_repository.app.image_tag_mutability == "IMMUTABLE"
    error_message = "Image tags must be immutable."
  }

  assert {
    condition     = output.github_variables.AWS_REGION == "ap-south-1"
    error_message = "The default region must be ap-south-1."
  }
}

run "wildcard_subjects_are_refused" {
  command = plan

  variables {
    github_subject = "repo:Gurusaiprasadreddy@144678203/*"
  }

  expect_failures = [var.github_subject]
}
