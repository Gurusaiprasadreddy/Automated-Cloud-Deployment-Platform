# One application with a blue and a green slot behind a shared load balancer.
#
# Terraform creates the slots. After that DeployHub owns what runs in them: the
# traffic weights, the task definition and the number of tasks. Those are listed
# under ignore_changes, so a later apply does not undo a release.

locals {
  slots              = toset(["blue", "green"])
  create_role        = var.existing_execution_role_arn == null
  execution_role_arn = local.create_role ? aws_iam_role.execution[0].arn : var.existing_execution_role_arn
  initial_tasks      = { blue = var.initial_image_tag != null ? 1 : 0, green = 0 }
}

resource "aws_cloudwatch_log_group" "app" {
  name              = "/deployhub/${var.name}"
  retention_in_days = var.log_retention_days
}

# --- Network access ---------------------------------------------------------

resource "aws_security_group" "tasks" {
  name        = "${var.name}-tasks"
  description = "Tasks of ${var.name}"
  vpc_id      = var.vpc_id
}

resource "aws_vpc_security_group_ingress_rule" "from_alb" {
  count = var.enable_load_balancer ? 1 : 0

  security_group_id            = aws_security_group.tasks.id
  description                  = "Load balancer only"
  referenced_security_group_id = var.alb_security_group_id
  ip_protocol                  = "tcp"
  from_port                    = var.container_port
  to_port                      = var.container_port
}

resource "aws_vpc_security_group_egress_rule" "https" {
  security_group_id = aws_security_group.tasks.id
  description       = "HTTPS, needed for ECR and CloudWatch Logs"
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

# --- Traffic ----------------------------------------------------------------

resource "aws_lb_target_group" "slot" {
  for_each = local.slots

  name                 = "${var.name}-${each.key}"
  vpc_id               = var.vpc_id
  target_type          = "ip"
  protocol             = "HTTP"
  port                 = var.container_port
  deregistration_delay = 30

  health_check {
    path                = var.health_path
    matcher             = "200"
    interval            = 5 # the shortest AWS allows: a crash is noticed sooner
    timeout             = 4
    healthy_threshold   = 2
    unhealthy_threshold = 2
  }
}

# Both groups stay in the rule, because a group that no rule uses is not health-checked.
resource "aws_lb_listener_rule" "app" {
  count = var.enable_load_balancer ? 1 : 0

  listener_arn = var.listener_arn
  priority     = var.listener_priority

  condition {
    dynamic "host_header" {
      for_each = length(var.hostnames) > 0 ? [var.hostnames] : []

      content {
        values = host_header.value
      }
    }

    dynamic "path_pattern" {
      for_each = length(var.hostnames) > 0 ? [] : [["/*"]]

      content {
        values = path_pattern.value
      }
    }
  }

  action {
    type = "forward"

    forward {
      target_group {
        arn    = aws_lb_target_group.slot["blue"].arn
        weight = 100
      }

      target_group {
        arn    = aws_lb_target_group.slot["green"].arn
        weight = 0
      }
    }
  }

  lifecycle {
    ignore_changes = [action]
  }
}

# --- Tasks ------------------------------------------------------------------

# Used by ECS to start tasks. The application itself gets no AWS permissions.
resource "aws_iam_role" "execution" {
  count = local.create_role ? 1 : 0

  name = "${var.name}-execution"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy" "execution" {
  count = local.create_role ? 1 : 0

  name = "pull-image-and-write-logs"
  role = aws_iam_role.execution[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "ecr:GetAuthorizationToken" # does not support a narrower resource
        Resource = "*"
      },
      {
        Effect   = "Allow"
        Action   = ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"]
        Resource = var.repository_arn
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.app.arn}:*"
      },
    ]
  })
}

resource "aws_ecs_task_definition" "app" {
  family                   = var.name
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.cpu
  memory                   = var.memory
  execution_role_arn       = local.execution_role_arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode([{
    name                   = "app"
    image                  = "${var.repository_url}:${coalesce(var.initial_image_tag, "none")}"
    essential              = true
    readonlyRootFilesystem = true
    stopTimeout            = 30
    linuxParameters        = { capabilities = { add = [], drop = ["ALL"] } } # AWS returns the empty list; leaving it out shows a change on every plan
    environment            = [{ name = "PORT", value = tostring(var.container_port) }]
    portMappings           = [{ containerPort = var.container_port, protocol = "tcp" }]

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.app.name
        "awslogs-region"        = var.region
        "awslogs-stream-prefix" = "task"
      }
    }
  }])
}

resource "aws_ecs_service" "slot" {
  for_each = var.enable_services ? local.slots : toset([])

  name            = "${var.name}-${each.key}"
  cluster         = var.cluster_arn
  task_definition = aws_ecs_task_definition.app.arn
  launch_type     = "FARGATE"
  desired_count   = local.initial_tasks[each.key]

  health_check_grace_period_seconds = 30

  # Stops ECS from restarting a broken version forever. Going back is DeployHub's decision.
  deployment_circuit_breaker {
    enable   = true
    rollback = false
  }

  network_configuration {
    subnets          = var.subnet_ids
    security_groups  = [aws_security_group.tasks.id]
    assign_public_ip = var.assign_public_ip
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.slot[each.key].arn
    container_name   = "app"
    container_port   = var.container_port
  }

  lifecycle {
    ignore_changes = [task_definition, desired_count]
  }

  # A service can only use a target group that is attached to a listener, and its
  # tasks can only start while the role still has its permissions.
  depends_on = [aws_lb_listener_rule.app, aws_iam_role_policy.execution]
}

# --- Automatic scaling ------------------------------------------------------

# DeployHub turns scaling on for the slot with traffic and off for the other one.
# An idle slot needs a minimum of 0: with more, AWS would start its old version again.
resource "aws_appautoscaling_target" "slot" {
  for_each = var.max_tasks > 1 ? aws_ecs_service.slot : {}

  service_namespace  = "ecs"
  scalable_dimension = "ecs:service:DesiredCount"
  resource_id        = "service/${reverse(split("/", var.cluster_arn))[0]}/${each.value.name}"
  min_capacity       = local.initial_tasks[each.key]
  max_capacity       = var.max_tasks

  suspended_state {
    dynamic_scaling_in_suspended  = local.initial_tasks[each.key] == 0
    dynamic_scaling_out_suspended = local.initial_tasks[each.key] == 0
    scheduled_scaling_suspended   = local.initial_tasks[each.key] == 0
  }

  lifecycle {
    ignore_changes = [min_capacity, suspended_state]
  }
}

resource "aws_appautoscaling_policy" "cpu" {
  for_each = aws_appautoscaling_target.slot

  name               = "${var.name}-${each.key}-cpu"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = each.value.service_namespace
  scalable_dimension = each.value.scalable_dimension
  resource_id        = each.value.resource_id

  target_tracking_scaling_policy_configuration {
    target_value       = var.target_cpu_percent
    scale_out_cooldown = 60
    scale_in_cooldown  = 120

    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
  }
}
