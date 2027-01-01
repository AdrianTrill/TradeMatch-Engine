variable "email" {
  description = "Where AWS writes if this starts to cost money, or nothing for no such warning"
  type        = string
  default     = ""
}

variable "package" {
  description = "The server's package, which CMake builds as tradematch_leaderboard"
  type        = string
  default     = "../../build-wasm/leaderboard.zip"
}

variable "pages" {
  description = "The pages whose visitors' browsers may use it"
  type        = list(string)
  default     = ["https://adriantrill.github.io", "http://127.0.0.1:8317"]
}

variable "repository" {
  description = "The GitHub repository whose main branch may update the server"
  type        = string
  default     = "AdrianTrill/TradeMatch-Engine"
}

variable "region" {
  description = "Where it all runs: a new AWS account has one region, and for most of Europe it is Stockholm"
  type        = string
  default     = "eu-north-1"
}
