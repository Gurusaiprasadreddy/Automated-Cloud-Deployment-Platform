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
    defaults = { arn = "arn:aws:iam::123456789012:role/mock" }
  }
  mock_resource "aws_ecs_task_definition" {
    defaults = { arn = "arn:aws:ecs:ap-south-1:123456789012:task-definition/sample-app:1" }
  }
}

run "network" {
  assert {
    condition     = length(distinct(aws_subnet.public[*].availability_zone)) == 2 && length(distinct(aws_subnet.public[*].cidr_block)) == 2
    error_message = "The load balancer needs two subnets in different zones."
  }
}

run "restricting_visitors" {
  variables {
    allowed_cidrs = ["203.0.113.10/32"]
  }

  assert {
    condition     = [for r in aws_vpc_security_group_ingress_rule.alb_http : r.cidr_ipv4] == ["203.0.113.10/32"]
    error_message = "Only the listed addresses may reach the load balancer."
  }
}

run "first_release_goes_to_blue" {
  module {
    source = "../modules/app"
  }

  variables {
    name                  = "sample-app"
    region                = "ap-south-1"
    cluster_arn           = "arn:aws:ecs:ap-south-1:123456789012:cluster/deployhub"
    vpc_id                = "vpc-1"
    subnet_ids            = ["subnet-1", "subnet-2"]
    alb_security_group_id = "sg-alb"
    listener_arn          = "arn:aws:elasticloadbalancing:ap-south-1:123456789012:listener/app/deployhub/1111111111111111/2222222222222222"
    listener_priority     = 100
    repository_url        = "123456789012.dkr.ecr.ap-south-1.amazonaws.com/deployhub/sample-app"
    repository_arn        = "arn:aws:ecr:ap-south-1:123456789012:repository/deployhub/sample-app"
    initial_image_tag     = "abc123"
  }

  assert {
    condition     = aws_ecs_service.slot["blue"].desired_count == 1 && aws_ecs_service.slot["green"].desired_count == 0
    error_message = "Only blue may run at first."
  }

  assert {
    condition     = sort([for t in one(one(aws_lb_listener_rule.app.action).forward).target_group : tostring(t.weight)]) == tolist(["0", "100"])
    error_message = "Both slots must be in the rule, with all traffic on one."
  }

  assert {
    condition     = aws_vpc_security_group_ingress_rule.from_alb.referenced_security_group_id == "sg-alb" && aws_vpc_security_group_ingress_rule.from_alb.cidr_ipv4 == null
    error_message = "Tasks must accept traffic from the load balancer only."
  }

  assert {
    condition     = endswith(jsondecode(aws_ecs_task_definition.app.container_definitions)[0].image, "/deployhub/sample-app:abc123")
    error_message = "The task must run the requested image."
  }
}

run "without_an_image_nothing_runs" {
  module {
    source = "../modules/app"
  }

  variables {
    name                  = "sample-app"
    region                = "ap-south-1"
    cluster_arn           = "arn:aws:ecs:ap-south-1:123456789012:cluster/deployhub"
    vpc_id                = "vpc-1"
    subnet_ids            = ["subnet-1", "subnet-2"]
    alb_security_group_id = "sg-alb"
    listener_arn          = "arn:aws:elasticloadbalancing:ap-south-1:123456789012:listener/app/deployhub/1111111111111111/2222222222222222"
    listener_priority     = 100
    repository_url        = "123456789012.dkr.ecr.ap-south-1.amazonaws.com/deployhub/sample-app"
    repository_arn        = "arn:aws:ecr:ap-south-1:123456789012:repository/deployhub/sample-app"
  }

  # A separate state, because ignore_changes would keep the previous run's count.
  state_key = "no_image"

  assert {
    condition     = alltrue([for s in aws_ecs_service.slot : s.desired_count == 0])
    error_message = "No tasks may start without an image."
  }
}
