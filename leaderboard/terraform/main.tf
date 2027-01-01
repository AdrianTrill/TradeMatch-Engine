# The leaderboard on AWS: an HTTP API in front of a Lambda function, with a DynamoDB table behind it. README.md, a folder
# up, says how to put it there and how to take it down.

terraform {
  required_version = ">= 1.9"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

provider "aws" {
  region = var.region
  default_tags {
    tags = { project = local.name }
  }
}

locals {
  name = "tradematch-leaderboard"
}

# What it keeps: ../store.mjs says what is in there. AWS gives away 25 reads and 25 writes a second, for good, and with
# them set aside the table can never use more.
resource "aws_dynamodb_table" "leaderboard" {
  name           = local.name
  billing_mode   = "PROVISIONED"
  read_capacity  = 25
  write_capacity = 25
  hash_key       = "board"
  range_key      = "name"

  attribute {
    name = "board"
    type = "S"
  }
  attribute {
    name = "name"
    type = "S"
  }
  attribute {
    name = "made"
    type = "N"
  }

  local_secondary_index {
    name               = "by_money"
    range_key          = "made"
    projection_type    = "INCLUDE"
    non_key_attributes = ["shown", "ai"]
  }

  ttl {
    attribute_name = "expires"
    enabled        = true
  }
}

# The server, which may read and write that table, write its own log, and nothing else.
resource "aws_lambda_function" "server" {
  function_name    = local.name
  role             = aws_iam_role.server.arn
  runtime          = "nodejs26.x"
  architectures    = ["arm64"]
  handler          = "leaderboard/index.handler"
  filename         = var.package
  source_code_hash = filebase64sha256(var.package)
  memory_size      = 1769 # which comes with one whole processor
  timeout          = 10

  environment {
    variables = { TABLE = aws_dynamodb_table.leaderboard.name }
  }

  # From here on GitHub updates the code, together with the page, so that both always have the same build of the engine.
  lifecycle {
    ignore_changes = [filename, source_code_hash]
  }

  depends_on = [aws_cloudwatch_log_group.server, aws_iam_role_policy.server]
}

resource "aws_cloudwatch_log_group" "server" {
  name              = "/aws/lambda/${local.name}"
  retention_in_days = 14
}

resource "aws_iam_role" "server" {
  name = "${local.name}-server"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "lambda.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy" "server" {
  name = "table-and-log"
  role = aws_iam_role.server.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:Query"]
        Resource = [aws_dynamodb_table.leaderboard.arn, "${aws_dynamodb_table.leaderboard.arn}/index/*"]
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.server.arn}:*"
      },
    ]
  })
}

# The way in. It turns away more than two requests a second, once the first fifty are used up, which limits what a flood of
# them could cost.
resource "aws_apigatewayv2_api" "leaderboard" {
  name          = local.name
  protocol_type = "HTTP"
  cors_configuration {
    allow_origins = var.pages
    allow_methods = ["GET", "POST"]
    allow_headers = ["content-type"]
    max_age       = 86400
  }
}

resource "aws_apigatewayv2_stage" "leaderboard" {
  api_id      = aws_apigatewayv2_api.leaderboard.id
  name        = "$default"
  auto_deploy = true
  default_route_settings {
    throttling_rate_limit  = 2
    throttling_burst_limit = 50
  }
}

resource "aws_apigatewayv2_integration" "server" {
  api_id                 = aws_apigatewayv2_api.leaderboard.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.server.invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_route" "server" {
  for_each  = toset(["GET /today", "POST /today", "POST /games"])
  api_id    = aws_apigatewayv2_api.leaderboard.id
  route_key = each.key
  target    = "integrations/${aws_apigatewayv2_integration.server.id}"
}

resource "aws_lambda_permission" "api" {
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.server.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.leaderboard.execution_arn}/*"
}

# What the Playground workflow may do here when it deploys the page from main: update the function's code. GitHub proves
# who it is with a token that lasts for that one run, so there is no key to keep or to lose.
resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

resource "aws_iam_role" "deploy" {
  name = "${local.name}-deploy"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRoleWithWebIdentity"
      Principal = { Federated = aws_iam_openid_connect_provider.github.arn }
      Condition = {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = "repo:${var.repository}:ref:refs/heads/main"
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "deploy" {
  name = "update-the-code"
  role = aws_iam_role.deploy.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["lambda:UpdateFunctionCode", "lambda:GetFunction"]
      Resource = aws_lambda_function.server.arn
    }]
  })
}

# If there is an address for it, an email when a month costs more than a dollar, and another if it is heading past five. A
# new account's credits are left out, or they would hide what this costs until they have run out.
resource "aws_budgets_budget" "monthly" {
  count        = var.email == "" ? 0 : 1
  name         = local.name
  budget_type  = "COST"
  limit_amount = "5"
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  cost_types {
    include_credit = false
    include_refund = false
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 1
    threshold_type             = "ABSOLUTE_VALUE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = [var.email]
  }
  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "FORECASTED"
    subscriber_email_addresses = [var.email]
  }
}
