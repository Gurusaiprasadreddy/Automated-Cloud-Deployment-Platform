module "registry" {
  source = "../modules/registry"

  name = var.ecr_repository
}

module "github" {
  source = "../modules/github-oidc"
  count  = var.enable_github_oidc ? 1 : 0

  role_name       = "deployhub-ci"
  subject         = var.github_subject
  repository_arns = [module.registry.arn]
}
