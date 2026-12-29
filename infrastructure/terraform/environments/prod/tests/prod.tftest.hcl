# Runs offline: no AWS account is contacted.
mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = { names = ["ap-south-1a", "ap-south-1b", "ap-south-1c"] }
  }
  mock_data "aws_ecr_repository" {
    defaults = {
      arn            = "arn:aws:ecr:ap-south-1:123456789012:repository/deployhub/sample-app"
      repository_url = "123456789012.dkr.ecr.ap-south-1.amazonaws.com/deployhub/sample-app"
    }
  }
  mock_resource "aws_lb" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-south-1:123456789012:loadbalancer/app/deployhub/1111111111111111" }
  }
  mock_resource "aws_lb_listener" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-south-1:123456789012:listener/app/deployhub/1111111111111111/2222222222222222" }
  }
  mock_resource "aws_lb_target_group" {
    defaults = { arn = "arn:aws:elasticloadbalancing:ap-south-1:123456789012:targetgroup/slot/3333333333333333" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/created" }
  }
  mock_resource "aws_ecs_task_definition" {
    defaults = { arn = "arn:aws:ecs:ap-south-1:123456789012:task-definition/sample-app:1" }
  }
  mock_resource "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:ap-south-1:123456789012:alerts" }
  }
}

run "defaults_create_nothing_billed_by_the_hour" {
  state_key = "defaults"

  assert {
    condition     = length(output.billed_by_the_hour) == 0 && output.url == null
    error_message = "The defaults must not include hourly charges."
  }

  assert {
    condition     = length(output.sample_app.services) == 0 && output.sample_app.listener_rule_arn == null
    error_message = "The defaults must not create services or load balancer rules."
  }
}
