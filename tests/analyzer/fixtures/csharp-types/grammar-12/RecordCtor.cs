using App.Models;

namespace App.Services;

public record Point(Pt Origin, int X);

public record struct Span(Sub Start);
