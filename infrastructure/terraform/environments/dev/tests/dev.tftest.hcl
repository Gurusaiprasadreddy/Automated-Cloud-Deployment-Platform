# Runs offline: no AWS account is contacted.
mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "123456789012" }
  }
  mock_data "aws_region" {
    defaults = { region = "ap-south-1" }
  }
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
  mock_resource "aws_appautoscaling_target" {
    defaults = { arn = "arn:aws:application-autoscaling:ap-south-1:123456789012:scalable-target/0ec51a2b" }
  }
  mock_resource "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:ap-south-1:123456789012:alerts" }
  }
}

# Used by the runs that test one module on its own.
variables {
  name                      = "sample-app-test"
  cluster_arn               = "arn:aws:ecs:ap-south-1:123456789012:cluster/deployhub"
  vpc_id                    = "vpc-1"
  subnet_ids                = ["subnet-1", "subnet-2"]
  assign_public_ip          = true
  listener_priority         = 100
  repository_url            = "123456789012.dkr.ecr.ap-south-1.amazonaws.com/deployhub/sample-app"
  repository_arn            = "arn:aws:ecr:ap-south-1:123456789012:repository/deployhub/sample-app"
  cidr_block                = "10.99.0.0/16"
  target_group_arn_suffixes = { blue = "targetgroup/blue/1", green = "targetgroup/green/1" }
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

run "services_without_a_load_balancer_are_refused" {
  command   = plan
  state_key = "refused"

  module {
    source = "../../modules/app"
  }

  variables {
    region          = "ap-south-1"
    enable_services = true
  }

  expect_failures = [var.enable_services]
}

run "everything_switched_on" {
  state_key = "full"

  variables {
    enable_load_balancer = true
    enable_services      = true
    enable_nat_gateway   = true
    initial_image_tag    = "abc123"
    alert_email          = "test@example.com"
  }

  assert {
    condition     = output.sample_app.alerts_topic_arn != null && output.sample_app.max_tasks == 3 && output.sample_app.log_group != null && output.deployer_role_arn != null && length(output.billed_by_the_hour) == 3 && length(output.sample_app.services) == 2 && output.url != null
    error_message = "The switches must create the load balancer, both services and the NAT gateway."
  }
}

run "deployer_can_only_change_its_own_app" {
  state_key = "deployer"

  module {
    source = "../../modules/deployer"
  }

  variables {
    service_arns         = ["arn:aws:ecs:ap-south-1:123456789012:service/c/blue", "arn:aws:ecs:ap-south-1:123456789012:service/c/green"]
    listener_rule_arn    = "arn:aws:elasticloadbalancing:ap-south-1:123456789012:listener-rule/app/x/1/2/3"
    scalable_target_arns = ["arn:aws:application-autoscaling:ap-south-1:123456789012:scalable-target/1"]
    task_family          = "sample-app-test"
    execution_role_arn   = "arn:aws:iam::123456789012:role/execution"
    alerts_topic_arn     = "arn:aws:sns:ap-south-1:123456789012:alerts"
    log_group_arn        = "arn:aws:logs:ap-south-1:123456789012:log-group:/deployhub/sample-app-test"
  }

  assert {
    condition = alltrue([
      for s in jsondecode(aws_iam_role_policy.release.policy).Statement :
      s.Sid == "Read" || !contains(flatten([s.Resource]), "*")
    ])
    error_message = "Every action that changes something must name its resources."
  }

  assert {
    condition     = one([for s in jsondecode(aws_iam_role_policy.release.policy).Statement : s.Resource if s.Sid == "Scaling"]) == ["arn:aws:application-autoscaling:ap-south-1:123456789012:scalable-target/1"]
    error_message = "DeployHub must be able to move automatic scaling between the slots."
  }
}

run "network_has_no_nat_gateway_by_default" {
  state_key = "network"

  module {
    source = "../../modules/network"
  }

  assert {
    condition     = length(aws_nat_gateway.main) == 0 && length(aws_eip.nat) == 0 && length(aws_route.nat) == 0
    error_message = "No NAT gateway or address may exist by default."
  }

  assert {
    condition     = length(distinct(concat(aws_subnet.public[*].cidr_block, aws_subnet.private[*].cidr_block))) == 4 && length(distinct(aws_subnet.public[*].availability_zone)) == 2
    error_message = "Four separate subnets in two zones are needed."
  }
}

run "app_release_settings" {
  state_key = "app"

  module {
    source = "../../modules/app"
  }

  variables {
    region                = "ap-south-1"
    enable_load_balancer  = true
    enable_services       = true
    alb_security_group_id = "sg-alb"
    listener_arn          = "arn:aws:elasticloadbalancing:ap-south-1:123456789012:listener/app/deployhub/1111111111111111/2222222222222222"
    initial_image_tag     = "abc123"
    max_tasks             = 3
    target_cpu_percent    = 25
  }

  assert {
    condition     = aws_appautoscaling_target.slot["blue"].min_capacity == 1 && !aws_appautoscaling_target.slot["blue"].suspended_state[0].dynamic_scaling_out_suspended && aws_appautoscaling_target.slot["blue"].resource_id == "service/deployhub/sample-app-test-blue"
    error_message = "The first release must be able to scale."
  }

  assert {
    condition     = alltrue([for p in aws_appautoscaling_policy.cpu : p.target_tracking_scaling_policy_configuration[0].target_value == 25])
    error_message = "Both slots must aim for the chosen CPU use."
  }

  assert {
    condition     = aws_appautoscaling_target.slot["green"].min_capacity == 0 && aws_appautoscaling_target.slot["green"].suspended_state[0].dynamic_scaling_out_suspended
    error_message = "Scaling must not start a task in the idle slot."
  }

  assert {
    condition     = aws_ecs_service.slot["blue"].desired_count == 1 && aws_ecs_service.slot["green"].desired_count == 0
    error_message = "Only blue may run at first."
  }

  assert {
    condition     = sort([for t in one(one(aws_lb_listener_rule.app[0].action).forward).target_group : tostring(t.weight)]) == tolist(["0", "100"])
    error_message = "Both slots must be in the rule, with all traffic on one."
  }

  assert {
    condition     = aws_vpc_security_group_ingress_rule.from_alb[0].referenced_security_group_id == "sg-alb" && aws_vpc_security_group_ingress_rule.from_alb[0].cidr_ipv4 == null
    error_message = "Tasks must accept traffic from the load balancer only."
  }

  assert {
    condition     = endswith(jsondecode(aws_ecs_task_definition.app.container_definitions)[0].image, "/deployhub/sample-app:abc123")
    error_message = "The task must run the requested image."
  }

  assert {
    condition = alltrue([
      for s in jsondecode(aws_iam_role_policy.execution[0].policy).Statement :
      s.Resource != "*" || s.Action == "ecr:GetAuthorizationToken"
    ])
    error_message = "The execution role must be limited to this app's resources."
  }
}

run "without_an_image_no_task_runs" {
  state_key = "no_image"

  module {
    source = "../../modules/app"
  }

  variables {
    max_tasks             = 1
    initial_image_tag     = null # also when a local terraform.tfvars sets one
    region                = "ap-south-1"
    enable_load_balancer  = true
    enable_services       = true
    listener_arn          = "arn:aws:elasticloadbalancing:ap-south-1:123456789012:listener/app/deployhub/1111111111111111/2222222222222222"
    alb_security_group_id = "sg-alb"
  }

  assert {
    condition     = length(aws_ecs_service.slot) == 2 && alltrue([for s in aws_ecs_service.slot : s.desired_count == 0]) && length(aws_appautoscaling_target.slot) == 0
    error_message = "No tasks may start without an image, and scaling is off with a maximum of 1."
  }
}

run "an_existing_role_replaces_the_created_one" {
  state_key = "existing_role"

  module {
    source = "../../modules/app"
  }

  variables {
    region                      = "us-east-1"
    existing_execution_role_arn = "arn:aws:iam::123456789012:role/LabRole"
  }

  assert {
    condition     = length(aws_iam_role.execution) == 0 && aws_ecs_task_definition.app.execution_role_arn == "arn:aws:iam::123456789012:role/LabRole"
    error_message = "No role may be created when one is supplied."
  }
}

run "alarms_notify_the_topic" {
  state_key = "alarms"

  module {
    source = "../../modules/monitoring"
  }

  variables {
    enable_alarms            = true
    load_balancer_arn_suffix = "app/deployhub/1"
  }

  assert {
    condition     = length(aws_cloudwatch_metric_alarm.errors) == 2 && length(aws_cloudwatch_metric_alarm.unhealthy) == 2
    error_message = "Error and health alarms are expected."
  }

  assert {
    condition     = alltrue([for a in concat(values(aws_cloudwatch_metric_alarm.errors), values(aws_cloudwatch_metric_alarm.unhealthy)) : contains(a.alarm_actions, aws_sns_topic.alerts.arn)])
    error_message = "Every alarm must notify the topic."
  }
}
