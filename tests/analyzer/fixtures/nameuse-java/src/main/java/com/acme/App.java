package com.acme;
import com.acme.util.Strings;
import com.acme.web.Controller;
import static com.acme.util.Maths.square;
public class App {
  public static void main(String[] args) {
    new Service().run();
    Strings.trim(" ");
    square(2);
    Shape s = new Circle();
    s.area();
    new Child().go();
    Class<?> c = Controller.class;
    String text = "pad baseDead";
  }
}
