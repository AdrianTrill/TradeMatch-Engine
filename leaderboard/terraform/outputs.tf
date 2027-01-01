output "address" {
  description = "For the page: the content of its leaderboard meta tag, in web/index.html"
  value       = aws_apigatewayv2_api.leaderboard.api_endpoint
}

output "deploy_role" {
  description = "For the Playground workflow: the repository's LEADERBOARD_ROLE variable"
  value       = aws_iam_role.deploy.arn
}
