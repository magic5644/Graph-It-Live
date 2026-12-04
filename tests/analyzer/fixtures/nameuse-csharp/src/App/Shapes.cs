namespace Acme;
public interface IShape { double Area(); double Perimeter(); }
public class Circle : IShape
{
    public double Area() => Radius();
    public double Perimeter() => 0;
    public double Radius() => 1;
}
