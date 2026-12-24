@ui-history @fake-github @firefox
Feature: Pipeline works in two Firefox windows at once
  Firefox shares six HTTP/1.1 connections per server between the windows of a
  profile. A live connection holds one for as long as its window is open, so
  windows that hold too many leave none for each other's assets and reads.

  Scenario: Two windows load, reload and stay live
    Given nine Repositories with a long history and a small active board
    When I open Pipeline in two Firefox windows
    Then both windows show the full board over HTTP/1.1
    When I reload each window in turn
    Then both windows show the full board over HTTP/1.1
    And each window holds one live connection
    When work is started elsewhere
    Then both windows show its card
    When I close the first window and more work is started elsewhere
    Then the second window shows that card too
