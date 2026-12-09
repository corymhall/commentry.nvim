---@module 'luassert'

describe("commentry.executor_client", function()
  local original_client
  local original_config
  local original_exepath
  local original_jobstart
  local original_chansend
  local original_chanclose
  local original_env_host
  local original_exec_host
  local original_inbox_dir

  before_each(function()
    original_client = package.loaded["commentry.executor_client"]
    original_config = package.loaded["commentry.config"]
    original_exepath = vim.fn.exepath
    original_jobstart = vim.fn.jobstart
    original_chansend = vim.fn.chansend
    original_chanclose = vim.fn.chanclose
    original_env_host = vim.env.COMMENTRY_EXECUTOR_HOST
    original_exec_host = vim.env.EXECUTOR_HOST
    original_inbox_dir = vim.env.COMMENTRY_INBOX_DIR
    vim.env.COMMENTRY_EXECUTOR_HOST = nil
    vim.env.EXECUTOR_HOST = nil
    vim.env.COMMENTRY_INBOX_DIR = "/tmp/commentry-test-state"
    package.loaded["commentry.executor_client"] = nil
  end)

  after_each(function()
    package.loaded["commentry.executor_client"] = original_client
    package.loaded["commentry.config"] = original_config
    vim.fn.exepath = original_exepath
    vim.fn.jobstart = original_jobstart
    vim.fn.chansend = original_chansend
    vim.fn.chanclose = original_chanclose
    vim.env.COMMENTRY_EXECUTOR_HOST = original_env_host
    vim.env.EXECUTOR_HOST = original_exec_host
    vim.env.COMMENTRY_INBOX_DIR = original_inbox_dir
  end)

  it("passes --host from config, prefers COMMENTRY_EXECUTOR_HOST, and restarts on host change", function()
    local launches = {}
    local closed_jobs = {}
    local next_job = 10

    vim.fn.exepath = function(bin)
      if bin == "commentry" then
        return "/usr/local/bin/commentry"
      end
      if bin == "executor" then
        return "/usr/local/bin/executor"
      end
      return ""
    end
    vim.fn.jobstart = function(argv)
      next_job = next_job + 1
      launches[#launches + 1] = { job = next_job, argv = argv }
      return next_job
    end
    vim.fn.chansend = function(_, data)
      return #data
    end
    vim.fn.chanclose = function(job)
      closed_jobs[#closed_jobs + 1] = job
      return 1
    end

    package.loaded["commentry.config"] = {
      executor = { host = "https://config.example.com" },
    }
    local Client = require("commentry.executor_client")

    Client.request({ method = "call", tool = "inbox.locations", input = vim.empty_dict() })
    assert.are.same(1, #launches)
    assert.are.same(
      { "/usr/local/bin/commentry", "executor-client", "--host", "https://config.example.com" },
      launches[1].argv
    )

    -- Same config reuses the active client without spawning a new job.
    Client.request({ method = "call", tool = "inbox.locations", input = vim.empty_dict() })
    assert.are.same(1, #launches)

    -- Setting COMMENTRY_EXECUTOR_HOST restarts the client and omits --host so the
    -- CLI reads COMMENTRY_EXECUTOR_HOST with higher precedence.
    vim.env.COMMENTRY_EXECUTOR_HOST = "https://env.example.com"
    Client.request({ method = "call", tool = "inbox.locations", input = vim.empty_dict() })
    assert.are.same(2, #launches)
    assert.are.same({ launches[1].job }, closed_jobs)
    assert.are.same({ "/usr/local/bin/commentry", "executor-client" }, launches[2].argv)

    -- Changing config.executor.host while COMMENTRY_EXECUTOR_HOST is unset also restarts.
    vim.env.COMMENTRY_EXECUTOR_HOST = nil
    package.loaded["commentry.config"] = {
      executor = { host = "https://second.example.com" },
    }
    Client.request({ method = "call", tool = "inbox.locations", input = vim.empty_dict() })
    assert.are.same(3, #launches)
    assert.are.same({ launches[1].job, launches[2].job }, closed_jobs)
    assert.are.same(
      { "/usr/local/bin/commentry", "executor-client", "--host", "https://second.example.com" },
      launches[3].argv
    )
  end)
end)
