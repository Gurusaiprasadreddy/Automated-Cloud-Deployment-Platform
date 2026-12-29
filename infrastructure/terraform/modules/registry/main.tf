resource "aws_ecr_repository" "app" {
  name                 = var.name
  image_tag_mutability = "IMMUTABLE" # a commit's tag always means the same image

  image_scanning_configuration {
    scan_on_push = true
  }
}

resource "aws_ecr_lifecycle_policy" "app" {
  repository = aws_ecr_repository.app.name

  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep the newest ${var.max_images} images"
      selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = var.max_images }
      action       = { type = "expire" }
    }]
  })
}
