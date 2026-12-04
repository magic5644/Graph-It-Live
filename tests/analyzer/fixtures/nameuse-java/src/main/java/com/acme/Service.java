package com.acme;
public class Service {
  public int counter;
  public void run() { helper(); }
  public void deadMethod() {}
  public void helper() {}
  public void onlyTests() {}
  @Override public String toString() { return ""; }
  public static class Nested { public void inner() {} }
}
