package com.acme;
public class Circle implements Shape {
  @Override public double area() { return radius(); }
  @Override public double perimeter() { return 0; }
  public double radius() { return 1; }
}
