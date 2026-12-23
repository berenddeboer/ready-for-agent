@ui-history @fake-github
Feature: Started and queued work reaches Pipeline promptly
  Operators start work on Repos and expect its card on Pipeline at once,
  whether or not GitHub answers or a live notification arrives. The page's
  cached data never expires in these scenarios, so a card can only come from
  the refresh that the action or a live change asked for.

  Background:
    Given nine Repositories with a long history and a small active board

  Scenario Outline: <action> on Repos while GitHub is slow, then view <view>
    Given Pipeline is open showing <view>
    And GitHub is holding pull request counts open
    When I <action> an Issue on Repos
    Then Repos shows the action as pending until it is accepted
    When I return to Pipeline
    Then its card is in the <lane> lane while GitHub is still pending
    And <other view> agrees about the card
    When GitHub answers the pull request counts
    Then Repos shows the new pull request count

    Examples:
      | action | view                 | other view           | lane  |
      | start  | All sources          | the Repository alone | build |
      | queue  | the Repository alone | All sources          | queue |

  Scenario Outline: Return before the <action> is acknowledged, viewing <view>
    Given Pipeline is open showing <view>
    And live notifications are being missed
    When I <action> an Issue on Repos and return before it is acknowledged
    Then Pipeline has no card for it yet
    When the action is acknowledged
    Then its card is in the <lane> lane

    Examples:
      | action | view                 | lane  |
      | start  | the Repository alone | build |
      | queue  | All sources          | queue |

  Scenario: A refused start leaves no card behind
    Given Pipeline is open showing All sources
    When I start an Issue the Harness refuses and return to Pipeline
    Then no card appears for the refused Issue
    And Repos shows why it failed

  Scenario: A board response older than the action arrives last
    Given Pipeline is open showing All sources
    When a board refresh is overtaken by a start
    Then the card appears after exactly one more board read

  Scenario: GitHub is unavailable, then the Harness reconnects and recovers
    Given Pipeline is open showing All sources
    And GitHub is unavailable
    When I queue an Issue on Repos
    Then Repos shows the action as pending until it is accepted
    And Repos still shows the last known pull request count
    When I return to Pipeline
    Then its card is in the queue lane
    When the Harness restarts with work the page was never told about
    Then Pipeline reconnects once and shows that work
    When GitHub recovers and I refresh the Repository
    Then Repos shows the new pull request count

  Scenario: Repeated navigation and a burst of changes stay bounded
    Given Pipeline is open showing All sources
    When I switch between Repos and Pipeline four times
    Then the page kept its live connections and did not read the board again
    When work started elsewhere appears on the open board
    And Issues and Work Items change many times during one board refresh
    Then one more board read shows the newest state
