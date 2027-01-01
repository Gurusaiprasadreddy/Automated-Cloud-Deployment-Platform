# The permissions DeployHub needs to release one application, and nothing else.

data "aws_caller_identity" "current" {}

data "aws_region" "current" {}

resource "aws_iam_role" "deployer" {
  name                 = var.name
  description          = "Used by DeployHub to release applications"
  max_session_duration = 43200

  # Admits identities of this account that are themselves allowed to assume the role.
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { AWS = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:root" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy" "release" {
  name = "release"
  role = aws_iam_role.deployer.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([
      {
        Sid      = "Services"
        Effect   = "Allow"
        Action   = ["ecs:DescribeServices", "ecs:UpdateService"]
        Resource = var.service_arns
      },
      {
        Sid      = "NewRevisions"
        Effect   = "Allow"
        Action   = "ecs:RegisterTaskDefinition"
        Resource = "arn:aws:ecs:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:task-definition/${var.task_family}:*"
      },
      {
        Sid       = "UseExecutionRole"
        Effect    = "Allow"
        Action    = "iam:PassRole"
        Resource  = var.execution_role_arn
        Condition = { StringEquals = { "iam:PassedToService" = "ecs-tasks.amazonaws.com" } }
      },
      {
        Sid      = "Traffic"
        Effect   = "Allow"
        Action   = "elasticloadbalancing:ModifyRule"
        Resource = var.listener_rule_arn
      },
      {
        Sid      = "Images"
        Effect   = "Allow"
        Action   = "ecr:DescribeImages"
        Resource = var.repository_arn
      },
      {
        Sid      = "Alerts"
        Effect   = "Allow"
        Action   = "sns:Publish"
        Resource = var.alerts_topic_arn
      },
      {
        # The group itself for listing its streams, and the streams for reading them.
        Sid      = "Logs"
        Effect   = "Allow"
        Action   = ["logs:DescribeLogStreams", "logs:GetLogEvents"]
        Resource = [var.log_group_arn, "${var.log_group_arn}:*"]
      },
      {
        # AWS does not support limiting these read-only actions to a resource.
        Sid    = "Read"
        Effect = "Allow"
        Action = [
          "cloudwatch:GetMetricData",
          "ecs:DescribeTaskDefinition",
          "elasticloadbalancing:DescribeRules",
          "elasticloadbalancing:DescribeTargetHealth",
        ]
        Resource = "*"
      },
      ], length(var.scalable_target_arns) == 0 ? [] : [
      {
        Sid      = "Scaling"
        Effect   = "Allow"
        Action   = "application-autoscaling:RegisterScalableTarget"
        Resource = var.scalable_target_arns
      },
    ])
  })
}
