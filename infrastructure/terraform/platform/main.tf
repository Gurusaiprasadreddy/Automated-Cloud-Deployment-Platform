data "aws_ecr_repository" "sample" {
  name = var.ecr_repository
}

resource "aws_ecs_cluster" "main" {
  name = "deployhub"
}

module "sample_app" {
  source = "../modules/app"

  name                  = "sample-app"
  region                = var.region
  cluster_arn           = aws_ecs_cluster.main.arn
  vpc_id                = aws_vpc.main.id
  subnet_ids            = aws_subnet.public[*].id
  alb_security_group_id = aws_security_group.alb.id
  listener_arn          = aws_lb_listener.http.arn
  listener_priority     = 100
  repository_url        = data.aws_ecr_repository.sample.repository_url
  repository_arn        = data.aws_ecr_repository.sample.arn
  initial_image_tag     = var.initial_image_tag

  # Tasks need the internet route to pull their image.
  depends_on = [aws_route_table_association.public]
}
