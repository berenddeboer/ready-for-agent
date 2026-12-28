@ui-history
Feature: Implement remotely from the issue menu
  Scenario: The action follows the configuration, tracker, backend and bootstrap task
    Given Repositories with OpenCode, with Grok Build and with a Linear tracker
    When I open the Repos page
    Then no Repository offers Implement remotely
    Given remote execution is configured
    When I open the Repos page
    Then only the OpenCode Repository offers Implement remotely, disabled for its missing bootstrap task
    And its earlier remote Work Item has a Remote badge on Repos and Pipeline
    And the badge shows the MicroVM details and estimated AWS cost
    And Statistics shows the remote execution costs

  Scenario: Remote execution stays hidden unless the Harness starts with --experimental
    Given Repositories with OpenCode, with Grok Build and with a Linear tracker
    And remote execution is configured
    When the Harness restarts without --experimental
    And I open the Repos page
    Then no Repository offers Implement remotely
    And its earlier remote Work Item has a Remote badge on Repos and Pipeline
    And the badge shows the MicroVM details and estimated AWS cost
    And Settings omits remote execution and keeps the saved configuration on Save
    And Statistics shows the remote execution costs
    When the Harness restarts with --experimental
    And I open the Repos page
    Then only the OpenCode Repository offers Implement remotely, disabled for its missing bootstrap task
    And Settings shows the saved remote execution configuration

  Scenario: A refused remote start shows why and creates no Work Item
    Given Repositories with OpenCode, with Grok Build and with a Linear tracker
    And remote execution is configured
    And the menu's check finds the OpenCode Repository ready
    When I open the Repos page
    And I choose Implement remotely
    Then Repos shows the Harness's reason and the Issue can still be started
