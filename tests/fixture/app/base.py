class Base:
    def save(self):
        """Persist the object."""
        return self.validate()

    def validate(self):
        return True
